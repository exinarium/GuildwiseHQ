# GWP-557: shifts refused with reason busy are normal

Server only (`apps/server`, plus two additive fields in `packages/shared`). The runner is not changed; its busy refusal stays the safety net.

## Questions

1. Why was a platform bug (GWP-534) filed for busy refusals when `scanRejectionStorms` already excludes `busy`?
2. Does the per-card Desk path (`applyShiftRejected`, `raiseRejectionStormItem`) ever fire for busy?
3. Where does one line about a computer that stays at full capacity go in Ada's report?
4. Why does the server still offer shifts to a full computer, and can it know reliably that the computer is full?

## Findings

### 1. The busy exclusion never matched (root cause of GWP-534)

`apps/server/src/platform-team/detectors.ts` `scanRejectionStorms` (line ~214) filters
`s.rejection_reason NOT IN ('busy', 'auth_expired', 'runtime_unavailable')` and groups by `rejection_reason`.

But `applyShiftRejected` (`apps/server/src/commands/shifts.ts` line ~2000) stores the reason on the shift as
**`${msg.reason}: ${msg.detail}`** (free text, up to 600 chars) through `ShiftEnded.rejectionReason` and the projection
(`apps/server/src/projections/shifts.ts` `ShiftEnded`). For a busy refusal the runner always sends a detail
(`busyDetail(capacity)` in `apps/runner/src/shifts/supervisor.ts`), so the stored value is for example:

```
busy: 16 shifts already running (limit 16), source: platform cap; held by GWP-526 (Ken), GWP-479 (Dennis), ...
```

That never equals `'busy'`, so the exclusion is dead code. GWP-534's title proves it:
`Rejection storm: 10 shifts refused with busy: 16 shifts already running (limit 16), source: platform cap; held by ...`.
The same holds for `auth_expired` and `runtime_unavailable` (both carry a detail). Both commits are from 2026-10-17/18:
the reason format and the detector were written a day apart and never tested together. The only existing test
(`apps/server/test/platform-team.test.ts` "files a rejection storm once per hour") inserts the bare string
`'worktree_failed'`, which is not what production stores.

A side effect: storms are grouped by the whole text. For busy, the `held by ...` list stays the same while the same
shifts run, so 10 identical strings in 30 minutes are easy to reach during a burst.

Only card shifts get a `rejection_reason` (DevOps, question, BA task, release-prep and CEO rejections end through their
own paths without one), so the detector only ever sees card shifts.

### 2. The per-card Desk path does not include busy

In `applyShiftRejected` the `rejection` object (which feeds `rejectionBackoffEvents` and, after `REJECTION_DESK_AT = 3`
identical ones, `raiseRejectionStormItem`) is only set for `worktree_failed` with a branch problem, a file-less
`rebase_conflict`, `repo_missing`, `worktree_failed`, `runtime_unavailable` (except `account_missing:`) and `internal`.
`busy` never sets it, so no back-off and no `worktree_rejections` Desk item. This only needs a regression test. The
only Desk items GWP-534 caused came from `reportBug` -> `notifyNewBug` -> `notifyPlatformDesk` (`platform-team/intake.ts`),
so fixing the detector also removes them.

A busy refusal still posts the card message "Waiting: workstation X is at its shift limit ..." (`shiftCapMessage`).
That is a card-thread system message, not a Desk item or notification, and it is outside this card. Fix 4 makes it rare.

### 3. Ada's report

The daily floor report is built from `buildFloorDigest` (`apps/server/src/ceo/digest.ts`). It is typed by
`FloorDigestSchema` and rendered by `renderFloorReportFallback` in `packages/shared/src/reporter/index.ts`. The CEO brief
(`ceo/brief.ts` line ~328), the CEO pass (`ceo/pass.ts` ~538), `postCeoReport` / the fallback (`ceo/report.ts`) and
`commands/schedule-digest.ts` all go through it. `localHolds` (A24: "Waiting for approval on a workstation (over 1 hour)")
is an exact precedent for a per-workstation line. It is an optional field that does not make a day worth a report on
its own. The new line follows the same pattern.

### 4. Why busy still happens although the dispatcher checks `slotsFull`

`Dispatcher.pass` (`apps/server/src/dispatcher/dispatcher.ts` ~300) computes `load` once per pass from `shiftLoad()`
(`status <> 'ended' AND takesSlotSql()`), and `slotsFull` compares it to `min(conn.maxShifts, conn.enforcedMaxShifts)`.
The limit is known correctly (GWP-534: server and runner both 16). The **count** lags the runner because of the order of
events at the end of a shift:

1. The runner sends `shift.ended` at the end of `Supervisor.run` (`supervisor.ts` ~3757).
2. The server projects `ShiftEnded` (`status='ended'`). `ShiftEnded` is in `TRIGGER_TYPES`, so **a dispatch pass runs
   immediately**, sees a free slot and sends `shift.start`.
3. On the runner the shift is still in `this.active` (it counts toward `slotCount`) until the `finally` block of
   `startShift` (~1580-1618) has finished its cleanup: `endCardFence`, repository restore, `removeReadOnlyCheckout`,
   `removePrepTaskWorktree`, browser close and `detachClone`. Only then does it run `this.active.delete`. These are git
   and file operations, often seconds.
4. The new `shift.start` arrives in that window and is refused `busy`. The refusal ends that shift (`ShiftEnded`
   again), which triggers another immediate pass. The 30 s cool-down in `handlers.ts` (`shift.rejected`) is per agent,
   so the next free agent on the same computer is offered a shift and refused too. With 16 slots and many agents this
   gives the burst of 10 seen on 2026-12-22.

Two smaller gaps:

- `overflowPass` claims a card without adding it to `load`, so the DevOps, question, BA and release-prep passes later
  in the same pass can over-offer by one.
- A server-side end (reaper `lost`, claim lost, stop) while the runner still runs the process has the same effect as
  step 2.

**Can the server know?** Yes, mostly. The runner already sends a heartbeat every `HEARTBEAT_SEC` (15 s) with
`activeShifts` (ids of shifts in `this.active` that have a session, including those in end-of-shift cleanup) and
`load.runningShifts` (`supervisor.slotCount`). The server reads `load.maxShifts` from it (`recordEnforcedLimit`) but
ignores `activeShifts` for the load and ignores `runningShifts` entirely. A shift that the database says has ended but
that the last heartbeat still listed is still holding a slot on the runner. Counting the **union** of "not ended in the
database" and "listed in the last heartbeat" never counts more than the runner itself does. It only lags by at most one
heartbeat when a slot really frees, which is up to 15 s of delay on a computer that is at its limit.

What remains unknowable: a shift that started **and** ended within one heartbeat interval and is still cleaning up
(not in the database, not yet in a heartbeat), and runners too old to send `activeShifts`. For these the busy refusal
stays the safety net. A short hold after a busy refusal (fix 4b) stops it from turning into a burst.

## Options compared

### Identifying busy in the detector

| Option | For | Against |
|---|---|---|
| A. `LIKE 'busy:%'` / `split_part(rejection_reason, ':', 1)` in the SQL | No migration | Matches free text, which the card forbids while a structured reason exists |
| B. Store only the code in `rejection_reason` | No new column | Breaks the "what the runner said" measurement and `dispatch-rejections.test.ts` (expects the detail) |
| **C. New column `shifts.rejection_code` = the structured `msg.reason`** (via `ShiftEnded.rejectionCode`) | Structured, explicit, cheap; keeps the text column as it is | One migration, one additive event field |

**C is the recommendation.**

### Grouping of the other reasons

Grouping by `rejection_code` would merge storms whose details differ, and would make `auth_expired` /
`runtime_unavailable` storms with differing details visible. It would also change signatures, titles and counting for
non-busy reasons. The card requires that non-busy storms behave "exactly as today". **Keep the grouping, signature and
title by the full `rejection_reason`. Only exclude rows whose `rejection_code` is `busy`.** Mixed bursts then count only
their non-busy rows, as required. Leave the existing text `NOT IN (...)` clause as it is: it changes nothing today, and
removing it would be a behaviour decision about `auth_expired` / `runtime_unavailable` that this card does not ask for
(see "Follow-up").

### Do not offer to a full computer

| Option | For | Against |
|---|---|---|
| a. Use heartbeat `load.runningShifts` as a floor (`max(db, hb)`) | Trivial | A stale heartbeat misses shifts started since it was sent: a later end in the database makes `max` too low, so the race stays |
| **b. Union of database open shifts and the shift ids in the last heartbeat** | Never counts more than the runner itself; closes the end-of-shift race | Needs the ids kept on `RunnerConn`; up to 15 s delay after a real free slot on a full computer |
| **c. Hold after a busy refusal**: a computer that just answered busy (with `capacity`) is full until its next heartbeat shows a free slot, or 30 s | One refusal instead of a burst; covers old runners and the remaining edge cases | Alone, it still costs one refusal per race |
| d. Delay the pass after `ShiftEnded` | — | Arbitrary timing; slows every other computer |

**Recommendation: b + c, plus counting overflow claims in `load`.**

## Design

### 4a. Structured rejection code on the shift

- **Migration** `apps/server/migrations/<next>_shift_rejection_code.sql` (the latest is `3068_...`; take the next free
  number at build time):
  ```sql
  -- The structured reason a runner turned a shift away (ShiftRejectReason: busy, worktree_failed, ...), next to the
  -- free-text rejection_reason ("reason: detail"). Projection of ShiftEnded.rejectionCode.
  ALTER TABLE shifts ADD COLUMN rejection_code text;
  ```
  No backfill is needed: the detector looks back 30 minutes and the report line looks back 24 hours, so older rows age
  out. Optional and harmless: backfill rows ended in the last 24 h with
  `split_part(rejection_reason, ':', 1)` where that is one of the `ShiftRejectReasonSchema` values. This is a one-off
  conversion of rows written in our own known format, not runtime matching. Without it, busy rows written just before
  the deploy have a NULL code and could still count toward one last storm in the first 30 minutes. **Do the
  backfill.**
- **Event** `packages/shared/src/events/shift.ts` `ShiftEnded` payload: add
  `rejectionCode: z.string().max(60).optional()` next to `rejectionReason`, with the comment "Outcome `rejected`: the
  runner's structured reason (`ShiftRejectReason`)". Use a string, not the enum, so a reason added later still replays.
- **Projection** `apps/server/src/projections/shifts.ts` `ShiftEnded`: `rejection_code=COALESCE($11, rejection_code)`,
  parameter `p.rejectionCode ?? null`.
- **Command** `apps/server/src/commands/shifts.ts` `applyShiftRejected`, in the loop that sets
  `ev.event.payload.rejectionReason`: also set `ev.event.payload.rejectionCode = msg.reason`.
- Check `apps/server/src/projections/rebuild.ts` and `test/rebuild-operational.test.ts`. `shifts` is a projected table,
  so nothing should be needed. Confirm a rebuild still passes.

### 4b. Detector excludes busy by code

`scanRejectionStorms`: add `AND s.rejection_code IS DISTINCT FROM 'busy'` to the `WHERE`. Use the shared
constant for the code rather than a literal if one fits (`ShiftRejectReasonSchema.enum.busy`). Nothing else changes:
grouping, `HAVING count(*) >= REJECTION_STORM.count`, signature, title, scope and `reportBug` stay as they are.
`reportBug` and `fileBugCard` are not touched.

### 4c. One line in Ada's report for a computer that stays full

- **Constant** (named, in `apps/server/src/ceo/digest.ts` next to `HIGH_RISK_LIMIT`, or in `packages/shared/src/platform`
  next to `REJECTION_STORM`):
  ```ts
  /** Busy refusals on one computer that make it "at full capacity" in the floor report: this many, spread over at least
   *  this long, within the look-back. Never a bug card, Desk item or notification (GWP-557). */
  export const FULL_CAPACITY_REPORT = { minRefusals: 10, minSpanMinutes: 60, lookbackHours: 24 } as const;
  ```
  "Sustained" means the first and last busy refusal of the computer are at least 60 minutes apart and there are at least
  10 of them in the last 24 hours. A single burst is not sustained. The builder records the values in the card thread
  (`aom comment`).
- **Query** in `buildFloorDigest`:
  ```sql
  SELECT w.name AS ws_name, count(*)::int AS n, min(s.ended_at) AS first_at, max(s.ended_at) AS last_at
    FROM shifts s JOIN workstations w ON w.id = s.workstation_id
   WHERE s.org_id=$1 AND s.outcome='rejected' AND s.rejection_code='busy' AND s.ended_at > $2
   GROUP BY w.id, w.name
  HAVING count(*) >= $3 AND max(s.ended_at) - min(s.ended_at) >= make_interval(mins => $4)
   ORDER BY n DESC, w.name
  ```
  `$2 = now - lookbackHours`. This is one row per computer, so at most one line per computer.
- **Schema** `packages/shared/src/reporter/index.ts` `FloorDigestSchema`: add an optional
  `fullCapacity: z.array(z.object({ workstation: z.string(), refusals: z.number().int().nonnegative(), hours: z.number().int().positive() })).optional()`
  (optional, so stored digests still parse). Do **not** add it to `floorDigestIsEmpty`: like spend, it rides along and
  never makes a report on its own.
- **Render** in `renderFloorReportFallback`, after `localHolds`, under a short `## Capacity` heading (only when the list
  is not empty), exactly one line per computer:
  `Computer ${workstation} refused ${refusals} shifts as busy over the last ${hours} hours: it is at full capacity.`
  `hours = max(1, ceil((last_at - first_at) / 3_600_000))`.
- The CEO brief already serialises the digest, so Ada sees the same fact. Nothing else is raised: no `reportBug`, no
  `raiseOrCoalesce`, no notification.

### 4d. Do not offer to a computer that is full (dispatcher)

1. **`RunnerConn`** (`apps/server/src/runner-gateway/registry.ts`): add in-memory fields:
   ```ts
   /** Shift ids the last heartbeat listed (`activeShifts`): a shift the server ended can still hold a slot while the
    *  runner cleans it up. */
   reportedShifts?: string[];
   reportedAt?: Date;
   /** The runner answered `busy` with its capacity: treat it as full until a heartbeat shows room, or until this time. */
   busyUntil?: number;
   ```
2. **Heartbeat** (`handlers.ts` `heartbeat`): set `conn.reportedShifts = msg.activeShifts.filter(UUID_RE.test)` and
   `conn.reportedAt = now`. If `conn.busyUntil` is set and
   `msg.load.runningShifts < (msg.load.maxShifts ?? conn.maxShifts)`, clear `busyUntil`.
3. **Busy hold** (`handlers.ts` `case 'shift.rejected'`): when `msg.reason === 'busy' && msg.capacity`, set
   `conn.busyUntil = now + BUSY_HOLD_MS`, with `BUSY_HOLD_MS = 2 * HEARTBEAT_SEC * 1000` (30 s), a named constant. A
   disk-hold busy (no `capacity`) is already covered by `conn.disk.hold`. The CEO busy is a CEO shift and does not use
   `slotsFull`.
4. **`Dispatcher.shiftLoad`**: count the union of open shifts and shifts still reported. Pass the pairs of connected
   computers whose `reportedAt` is not older than `2 * HEARTBEAT_SEC` (ignore a stale list):
   ```sql
   SELECT s.workstation_id, count(*)::int AS n
     FROM shifts s
    WHERE ${takesSlotSql('s')}
      AND (s.status <> 'ended'
           OR (s.workstation_id, s.id) IN (SELECT * FROM unnest($1::uuid[], $2::uuid[])))
    GROUP BY s.workstation_id
   ```
   Pairing by computer means a runner can only make **its own** computer look fuller. Only change
   `Dispatcher.shiftLoad`. `workstationDtos` and `EndpointLoad.load` (the other users of `takesSlotSql`) stay as they
   are: the Workstations page keeps showing database state.
5. **`slotsFull`** in `pass()`: return true also while `conn.busyUntil > nowMs`. This applies to every caller of
   `full`/`slotsFull` (card, preferred, overflow, DevOps, question, BA task, release-prep).
6. **`overflowPass`**: after a successful overflow claim, increment `load`. Either pass a callback in or return the
   claims and count them in `pass()` as `counted` does for the other passes.

The busy refusal on the runner stays unchanged as the safety net.

## Risks

- **Delay after a slot frees** on a computer at its limit: up to one heartbeat (15 s), or the 30 s hold after a busy.
  This only applies when the computer is at its limit. It is cheaper than a refused shift (a refused shift costs the
  agent a 30 s cool-down and posts a card message).
- **A runner keeps reporting a dead shift**: the server then counts a slot the runner also counts (`slotCount` counts
  every `active` entry), so the server is not wrong. A stale list (no heartbeat for 30 s) is ignored.
- **`heartbeat` also calls `stopIfClaimLost`** for reported ids. That is existing behaviour and is not changed.
- **Projection rebuild**: old `ShiftEnded` events have no `rejectionCode`, so after a rebuild old rows have a NULL code.
  That is harmless because both readers only look back 30 min or 24 h.
- **`FloorDigest` stored digests** without the field must still parse, so the field is optional.
- **Tests that build `FloorDigest` objects or snapshot the fallback text** may need the new optional field. Search
  `renderFloorReportFallback` and `buildFloorDigest` in `apps/server/test` and `packages/shared/test`.

## Acceptance criteria -> design -> test

| Criterion | Design | Test (new unless stated) |
|---|---|---|
| A burst of busy refusals (>= threshold) files no bug card and raises no storm Desk item | 4a + 4b | `platform-team.test.ts`: 10 shifts with `rejection_reason='busy: 16 shifts already running ...'`, `rejection_code='busy'`; `platformScan` twice -> `bugRows()` empty, no `desk_items` with subkind `platform_bug`. Second case, **end-to-end through the fake runner**: in `dispatch-rejections.test.ts`, send `shift.rejected` with `reason:'busy', detail, capacity` -> the stored `rejection_code` is `busy`, no `worktree_rejections` Desk item after 3+, no `retry_after` back-off |
| A burst with another reason still files the bug card and Desk item | 4b keeps the grouping | The existing "files a rejection storm once per hour" stays unchanged (NULL code, bare text). Add: 8 `worktree_failed: x` rows with `rejection_code='worktree_failed'` -> 1 bug, desk notice present. The existing `dispatch-rejections.test.ts` Desk-item tests stay green |
| A mixed burst counts only non-busy | 4b | 10 busy + 7 `internal: e` -> no bug; add 1 more `internal: e` -> 1 bug |
| Sustained busy for one computer -> at most one line in Ada's report, no card, Desk item or notification | 4c | `ceo`/digest test: 12 busy rows spread over 90 min -> `digest.fullCapacity` has 1 entry and the fallback text has exactly one matching line. 12 rows within 5 min -> no entry. Assert no new `platform_bugs` and `desk_items` rows. Shared renderer unit test for the line |
| The dispatcher does not offer to a computer whose known running count is at its limit | 4d | `dispatch-full.test.ts` or `workstation-shift-limit.test.ts`: limit 1, a shift ended in the database but listed in `r.heartbeat([id])` -> a queued card is **not** offered. Then `r.heartbeat([])` -> offered. Busy hold: `shift.rejected` busy with capacity -> no offer until a heartbeat with `runningShifts < limit`, or `w.t.clock` advanced 31 s. Another eligible computer (a second fake runner) still gets the card while the first is held. Overflow claim counted in `load` (optional unit) |
| Existing rejection-storm and dispatcher tests pass | — | Run `platform-team`, `dispatch-rejections`, `dispatch-full`, `workstation-shift-limit`, `shift-limit-unit`, `devops-queue`, `rebuild-operational`, the CEO report/digest tests and the shared reporter tests |

## Follow-up (not in this card)

- The text exclusion of `auth_expired` and `runtime_unavailable` in `scanRejectionStorms` has never worked either. The
  code's intent says they should not file storms, but the card keeps non-busy behaviour unchanged. Whether to apply the
  exclusion on `rejection_code` is a separate owner decision (suggested to the backlog).
- Whether GWP-534 should be closed is a manager decision. It is already `cancelled`.
