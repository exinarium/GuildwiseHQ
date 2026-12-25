# GWP-674: no false "Rejection storm" for shift refusals caused by a limit

Repository GuildwiseHQ, target branch `development`. Touches `packages/shared`, `apps/runner` and `apps/server`.
It belongs to group `env-limit-wait`. Build it after GWP-673, in the same session.

## Questions

1. Why was GWP-660 ("Rejection storm: 8 shifts refused with busy: 10 shifts already running (limit 10) ...") filed
   at 00:57 SAST on 25 December, when `development` already exempts `busy` from the storm detector?
2. What does the GWP-557 design (4a, 4b) already provide, and what is still missing for this card?
3. How can a refusal caused by a limit be told apart from a `busy` refusal that is not about a limit, using only
   structured fields, while older runners keep working?
4. Can a limit refusal reach the per-card Desk item (`raiseRejectionStormItem`)?

## Findings

### 1. What is already in place on `development`

| Piece | Where | State |
|---|---|---|
| `shifts.rejection_code` column with a 24 h backfill | `apps/server/migrations/3069_shift_rejection_code.sql` | done (GWP-557) |
| `ShiftEnded.rejectionCode` | `packages/shared/src/events/shift.ts:122` | done |
| Projection writes the column | `apps/server/src/projections/shifts.ts:121` | done |
| `applyShiftRejected` sets `rejectionCode = msg.reason` | `apps/server/src/commands/shifts.ts:2062` | done |
| Detector excludes the codes in `STORM_EXEMPT_REJECTION_CODES` (`busy`, `auth_expired`, `runtime_unavailable`) | `apps/server/src/platform-team/detectors.ts:231`, `packages/shared/src/platform/index.ts:70` | done (GWP-557, GWP-579) |
| Tests: busy burst gives no bug, worktree_failed burst gives a bug, a mixed burst counts only non-busy refusals, the code decides and not the text | `apps/server/test/platform-team.test.ts:355-431`, `apps/server/test/dispatch-rejections.test.ts:126-160` | done |

On the current `development` code a burst of shift-limit refusals therefore already files no bug. Acceptance
criterion 1 is met today, but only because every `busy` refusal is exempt.

### 2. GWP-660 came from a server without that code

- The exemption by code came in commits `a773aff06` (GWP-557), merged into `development` on 2026-12-23 16:56
  (`d559d0eb8`), and `ce7fae373` (GWP-579), merged on 2026-12-23 23:16. With them in place, a refusal stored with
  `rejection_code='busy'` cannot reach `reportBug`. The only path that writes `rejection_reason` is
  `applyShiftRejected`, and the same loop writes the code (`shifts.ts:2059-2063`).
- The title of GWP-660 has the old shape (`busy: <limit> ..., source: workstation setting; held by ...`). That is
  exactly the GWP-534 symptom: the old text filter `rejection_reason NOT IN ('busy', ...)` never matched a reason
  stored as "reason: detail".
- The local ref `origin/main` is at 2026-12-10. The read-only `guildwise-cloud` checkout pins `core` at 2026-11-29, and
  its detector still has the old text filter (`core/apps/server/src/platform-team/detectors.ts:225`). Both refs may be
  stale on this machine, so this is a strong lead and not proof.

**Conclusion.** The server that filed GWP-660 was most likely running a build from before 23 December. A release of
`development` to that server stops this class of bug. No change in this card can do that. The owner or DevOps should
check which build the platform server runs. This is recorded under "Notes for the owner" below.

### 3. The gap this card closes: `busy` is not always a limit

`busy` is one code for several situations on the runner:

| Runner site | Kind of shift | Is it a capacity limit? | Reaches the detector? |
|---|---|---|---|
| `supervisor.ts:1627` shift limit (`capacity` sent) | card, devops, ba, ... | yes: the shift limit | yes (card shifts) |
| `supervisor.ts:1597` disk hold (`busy` on a server with the disk guard, otherwise `worktree_failed`) | every kind that takes a slot | yes: a disk-space limit | yes (card shifts) |
| `supervisor.ts:1606` a CEO shift is already running | ceo | yes: one slot | no (no `rejection_reason`) |
| `supervisor.ts:1614` consultation slots full | consult | yes: reserved slots | no |
| `runner.ts:5459` `refuseBusy`: another shift of the same DevOps request | devops | no: a lock on one request | no |

Only card shifts get a `rejection_reason`, so only card shifts reach the detector (`shifts.ts:1970-1976`). Every other
kind ends through its own path.

Requirement 3 says a `busy` refusal that is not about a limit must still count. Today none of the card-shift `busy`
refusals is of that kind, but the blanket exemption would hide one added later (for example a locked worktree). The
fix is to mark limit refusals explicitly and to stop exempting `busy` as a whole.

### 4. The per-card Desk item

`applyShiftRejected` sets `rejection`, which drives the back-off and, after `REJECTION_DESK_AT = 3` identical
refusals, `raiseRejectionStormItem`. It does so only for `worktree_failed` (with a branch problem or not), a file-less
`rebase_conflict`, `repo_missing`, `runtime_unavailable` (except `account_missing:`) and `internal`
(`shifts.ts:2003-2017`). `busy` never sets it, so a shift-limit refusal never raises that Desk item.

The two Desk items GWP-660 caused both came from the bug path: `reportBug` → `notifyNewBug` → `notifyPlatformDesk`
(`platform-team/intake.ts:299`, Desk subkind `platform_bug`, pinned while the draft cannot be specified), and the
counter note `intake.ts:417`. Both disappear when no bug is filed.

Planner point 3: `runtime_unavailable` is exempt from the storm but still raises the per-card Desk item. That is
intended. It is the owner decision on GWP-579 R7 in the ledger ("keep raiseRejectionStormItem for runtime_unavailable").
It is not changed here.

### 5. Wire compatibility

`msg()` (`protocol/runner.ts:252`) builds a plain `z.object`, and zod drops unknown keys. A new optional field on
`shift.rejected` is therefore safe for older servers. A new value in `ShiftRejectReasonSchema` is not: an older server
would reject the whole message and the shift would never end. Every `msg.reason === 'busy'` branch on the server
(busy hold `handlers.ts:433`, `shiftCapMessage` `shifts.ts:2053`, `PASSING_REJECTIONS` `release/docs-prep-tasks.ts:72`,
the digest `ceo/digest.ts:145`) would also need a change. That would break requirement 4: the handling of a limit
refusal must stay as it is.

## Options

| Option | For | Against |
|---|---|---|
| A. New reason `at_limit` in `ShiftRejectReasonSchema` | One code | Breaks older servers (enum parse), and every `busy` branch would need the new reason, so parking and retry change |
| B. Server derives "limit" from `capacity` only | No runner change | Misses the disk hold (no `capacity`) and any future limit (GWP-673 environments). Implicit |
| **C. Additive `atLimit` field on `shift.rejected`, stored in a new column `shifts.rejection_limit`. The server also derives `shifts` from `capacity` for older runners** | Structured and explicit. `reason` stays `busy`, so parking, retry, the busy hold, the card message and the floor report do not change. Forward compatible | One migration, one event field, one capability |

**Recommendation: C.**

### Older runners (acceptance criterion 5)

A runner that does not name its limits sends `busy`, without `atLimit`, for:

- the shift limit, with `capacity` (every runner announcing `shift-limit:2`), and
- the disk hold, without `capacity`.

Today both are exempt. To keep that behaviour, the runner announces a new capability `reject-limit:1`. A `busy` from
a runner without it is classified like this:

- `capacity` present: `shifts`;
- otherwise: `unreported`, which means "busy from a runner that does not say which limit". It stays exempt as today.

A `busy` from a runner with `reject-limit:1` and no `atLimit` is not a limit, and it counts. Rows with no code at all
(written before migration 3069, or rebuilt from old events) have `rejection_limit` NULL and count, as they do today.

## Design

### Shared: `packages/shared/src/protocol/runner.ts`

```ts
/** Announced by a runner that names the capacity limit with every refusal caused by one (`shift.rejected.atLimit`). */
export const REJECT_LIMIT_CAPABILITY = 'reject-limit:1';
/**
 * The capacity limits a runner names in `shift.rejected.atLimit`: the shift limit (also the CEO slot and the
 * consultation slots), the disk-space hold and, from GWP-673, the test environment limit.
 */
export const SHIFT_REJECT_LIMITS = ['shifts', 'disk', 'environments'] as const;
export type ShiftRejectLimit = (typeof SHIFT_REJECT_LIMITS)[number];
```

In `ShiftRejectedSchema`, add:

```ts
  /**
   * Additive (`reject-limit:1`): the refusal is a capacity limit doing its work (the workstation is full), not a fault.
   * A string on the wire so a limit named later still parses on an older server; the known values are SHIFT_REJECT_LIMITS.
   */
  atLimit: z.string().min(1).max(40).optional(),
```

Add `'environments'` only if GWP-673's design refuses a shift for the environment limit (built first in the same
session). If GWP-673 keeps the card queued without a shift refusal, leave the value out.

### Shared: `packages/shared/src/events/shift.ts` (`ShiftEnded`)

```ts
      /** Outcome `rejected`: the capacity limit that turned the shift away (`shifts`, `disk`, ..., or `unreported` for
       *  a busy from a runner that does not name it). Absent: not a limit. */
      rejectionLimit: z.string().max(40).optional(),
```

### Shared: `packages/shared/src/platform/index.ts`

- Remove `'busy'` from `STORM_EXEMPT_REJECTION_CODES`, leaving `auth_expired` and `runtime_unavailable`. Rewrite the doc
  comment: a full workstation is excluded by `shifts.rejection_limit`, not by the code.
- Add the legacy value next to it:
  `export const UNREPORTED_REJECTION_LIMIT = 'unreported';`

### Migration: `apps/server/migrations/<next>_shift_rejection_limit.sql`

The latest is `3074_dependency_decisions.sql`. Take the next free number at build time.

```sql
-- The capacity limit that turned a shift away (ShiftRejected.atLimit: shifts, disk, ...; 'unreported' for a busy from a
-- runner that does not name it), next to rejection_code. The rejection-storm detector skips these rows: a full
-- workstation is not a fault.
ALTER TABLE shifts ADD COLUMN rejection_limit text;

-- Busy refusals written before this column keep the exemption they had (the detector looks back 30 minutes).
UPDATE shifts SET rejection_limit = 'unreported'
 WHERE outcome = 'rejected' AND rejection_code = 'busy' AND ended_at > now() - interval '24 hours';
```

### Server: projection `apps/server/src/projections/shifts.ts` (`ShiftEnded`)

Add `rejection_limit=COALESCE($12, rejection_limit)` with the parameter `p.rejectionLimit ?? null`. `shifts` is a
projected table, so a rebuild needs nothing more. Old events give NULL, which matters only for 30 minutes.

### Server: `apps/server/src/runner-gateway/registry.ts` and `handlers.ts`

- `RunnerConn`: `/** The runner announced reject-limit:1: it names every limit refusal (atLimit). */ namesRejectLimits?: boolean;`
- `hello` (`handlers.ts:1409`, next to `reportsShiftLimit`):
  `conn.namesRejectLimits = (msg.capabilities ?? []).includes(REJECT_LIMIT_CAPABILITY);`

### Server: `apps/server/src/commands/shifts.ts`

Add an exported pure function next to `shiftCapMessage`:

```ts
/**
 * Which capacity limit turned the shift away, from the structured fields only (never the text); null when the refusal is
 * not a limit. A busy from a runner that does not name its limits keeps today's exemption: with its capacity it is the
 * shift limit, without it 'unreported'.
 */
export function rejectionLimitOf(
  msg: { reason: string; atLimit?: string | undefined; capacity?: unknown },
  runnerNamesLimits: boolean,
): string | null {
  if (msg.atLimit) return msg.atLimit;
  if (msg.reason !== 'busy' || runnerNamesLimits) return null;
  return msg.capacity ? 'shifts' : UNREPORTED_REJECTION_LIMIT;
}
```

In `applyShiftRejected`:

1. Near the top of the card path compute
   `const atLimit = rejectionLimitOf(msg, ctx.services.runners.get(ws.id)?.namesRejectLimits === true);`.
   If the connection is gone, `false` gives the old behaviour, which is safe.
2. Guard the `rejection` branch (`shifts.ts:2003` and `:2007`): do not set `rejection` when `atLimit` is non-null.
   This changes nothing today, because every limit refusal is `busy`, and `busy` never sets it. It makes requirement 2
   explicit for the Desk path, so a future limit sent with another reason cannot raise the
   "keeps being turned away" item or a back-off.
3. In the loop at `shifts.ts:2059-2063`, also set
   `if (atLimit) ev.event.payload.rejectionLimit = atLimit;`.

Nothing else in the function changes: `reason` stays `busy`, and `shiftCapMessage`, the busy hold
(`handlers.ts:433`, keyed on `reason === 'busy' && capacity`) and `releaseClaimEvents` are untouched (requirement 4).

### Server: `apps/server/src/platform-team/detectors.ts` (`scanRejectionStorms`)

```sql
      WHERE s.outcome = 'rejected' AND s.ended_at > $1 AND s.rejection_reason IS NOT NULL
        AND s.rejection_limit IS NULL
        AND (s.rejection_code IS NULL OR s.rejection_code <> ALL($3::text[]))
```

Update the comment above the parameters: a capacity limit is matched on `rejection_limit`, and an expired sign-in or a
missing runtime on the code. Grouping, `HAVING`, signature, title, scope and `reportBug` stay as they are, so non-limit
storms behave exactly as today (requirement 3).

### Runner

- `apps/runner/src/runner.ts:3692`: add `REJECT_LIMIT_CAPABILITY` to the `hello` capabilities.
- `apps/runner/src/shifts/supervisor.ts` `reject(...)`: add a trailing optional parameter `atLimit?: ShiftRejectLimit`,
  following the positional style of the function, and send `...(atLimit ? { atLimit } : {})`.
- Callers:
  - shift limit (`:1627`): `'shifts'`.
  - disk hold (`:1597`): `'disk'`. Send it for both reasons. A server without the disk guard gets `worktree_failed` and
    is older than this field, so it drops it.
  - CEO slot (`:1606`) and consultation slots (`:1614`): `'shifts'`. These kinds never reach the detector, but the
    marker is true and keeps the rule simple.
  - `refuseBusy` (DevOps request already running): unchanged, with no `atLimit`. It is a lock, not capacity.
- If GWP-673 refuses a shift for the environment limit, its refusal passes `'environments'`.

## Risks

- **Existing tests that insert `busy` rows without a limit.** In `platform-team.test.ts` "a burst of busy refusals
  files no bug card" and "in a mixed burst only the non-busy refusals count" insert `rejection_code='busy'` and no
  `rejection_limit`. Under the new rule those rows count. Give the `refusals` helper a `limit` argument, and pass
  `'shifts'` for the busy rows. That is what production now writes. The assertions stay as they are. This is the
  intended change, not a weakened test.
- **Projection rebuild**: old `ShiftEnded` events have no `rejectionLimit`, so busy rows rebuilt from them count again.
  Only the 30-minute window matters. This is the same accepted risk as GWP-557.
- **Floor report** (`ceo/digest.ts:135`) keeps reading `rejection_code='busy'`. Busy refusals that are not a limit
  could then appear in the "at full capacity" line. None exist for card shifts today. Narrowing it to
  `rejection_limit IN ('shifts','unreported')` is a small follow-up and outside this card.
- **A runner with `reject-limit:1` that forgets `atLimit` on a new limit site** turns that site into a counting
  refusal. Runner tests pin the three sites.

## Notes for the owner

- GWP-660 (now cancelled) came from a server running a build from before 23 December (see Finding 2). Releasing
  `development` to the platform server already stops shift-limit refusals from filing storms. This card refines the
  rule and adds the structured limit code. It cannot fix a server that does not run it.

## Acceptance criteria → design → tests

| Criterion | Design | Test |
|---|---|---|
| 8+ shift-limit refusals in the window file no bug, no Desk item, no draft card | detector `rejection_limit IS NULL`; command stores `rejectionLimit` | `platform-team.test.ts`: 8 rows `rejection_code='busy'`, `rejection_limit='shifts'`, text `busy: 10 shifts already running (limit 10) ...`; `platformScan` twice: `bugRows()` empty, no `platform_bug` Desk item, no new card in the platform project. `dispatch-rejections.test.ts` "a shift refused as busy": the row also has `rejection_limit='shifts'` |
| The same number for a broken worktree still files the bug and the Desk item | detector keeps grouping and threshold | existing "a burst with another structured reason ..." and "files a rejection storm once per hour" stay green |
| In a mix, only non-limit refusals count | detector | update "in a mixed burst ..." (busy rows with limit `shifts`); add 10 limit rows + 7 `worktree_failed` gives no bug, then 1 more gives 1 bug. Add a non-limit busy case: 8 rows `rejection_code='busy'`, `rejection_limit` NULL give 1 bug (requirement 3) |
| Classified by the code, not the text | `rejection_limit` only | 8 rows with limit `shifts` and an unrelated text (`worktree_failed: whatever`) give no bug; 8 rows with the limit text and no limit give 1 bug |
| Old runner without the code: today's behaviour, no crash | `rejectionLimitOf` legacy branch; migration backfill | unit test of `rejectionLimitOf` (`atLimit` wins; busy + capacity without the capability gives `shifts`; busy without capacity or capability gives `unreported`; busy with the capability and no `atLimit` gives null; non-busy gives null). End to end in `dispatch-rejections.test.ts`: a fake runner without `reject-limit:1` sends busy + capacity and the row gets `shifts`; one with the capability sends busy + `atLimit:'disk'` and the row gets `disk`. NULL code and NULL limit rows storm as today (existing test) |
| Desk item path not reached by limit refusals | guard on `rejection` | `dispatch-rejections.test.ts`: 4 busy refusals with `atLimit` give no `worktree_rejections` item and no back-off (extends the existing case) |
| Runner sends the code | supervisor `reject(..., atLimit)` | `apps/runner/test/shift-limit.test.ts` "busy at the limit": the rejection has `atLimit: 'shifts'`; `disk-hold.test.ts`: `atLimit: 'disk'`; the hello announces `reject-limit:1` (next to the `shift-limit:2` test) |
| Nothing else changed | — | run `platform-team`, `dispatch-rejections`, `full-capacity-report`, `workstation-shift-limit`, `shift-limit-unit`, `rebuild-operational`, `ba-task-busy-queue`, and in the runner `shift-limit`, `disk-hold`, `consult-shift` |
