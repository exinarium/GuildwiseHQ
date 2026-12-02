# GWP-33: a held DevOps request must not block unrelated environment steps

## Question

On 2026-12-02 DevOps request 701eaef3a9 (postgres-test container) waited for a yes on the workstation. While it
waited, the next environment step (installing Chromium for the testers) never started, even though it did not need the
first request. Why does a held request block the rest of the queue, and how do we change that so that only work that
really depends on the held request waits? The rule must not auto-approve anything, must keep the order of the other
queued items, and must not add DevOps concurrency.

## Findings (how it works today)

### What "held" is

There are two kinds of "waiting for approval" for a DevOps request:

1. **Server-side approval** (`DevOpsApprovalNeeded`, Desk item): the request goes to `needs_approval` and the projection
   sets `shift_id = NULL` (`apps/server/src/projections/devops.ts:92`). The DevOps shift has ended, so the engineer's slot
   is free. This kind does **not** block the queue.
2. **Held on the workstation** (the case in the incident): the runner's local gate decides `hold`
   (`apps/runner/src/policy/devops-route.ts` `routeDevopsShift` -> `heldTask`, the hygiene routine through `gateHygiene`,
   and `holdOutside`). `Runner.holdDevopsShift` (`apps/runner/src/runner.ts:3554`) sends `shift.accepted` and puts one
   `devops.task` item in the local held store. The shift is **not** added to the supervisor, so the runner does not count
   it against its own shift limit and does not report it in `hello.activeShifts`/`heartbeat.activeShifts`.
   On the server the shift stays open (`status = 'starting'`, `accepted_at` set) and the request stays `running`
   with `shift_id` set, until the person approves or denies on the computer.

So the runner already releases its local slot. The blocking is all on the server.

### Why it blocks (root cause, confirmed)

- **The engineer's slot.** `devopsPass` (`apps/server/src/dispatcher/devops.ts:110`) gives each DevOps engineer one open
  shift plus the express slot (`devopsLane`, line 79). `openDevopsShifts` (line 92) counts every DevOps shift with
  `status <> 'ended'`, the held one included. With the held shift open, the next request (Chromium, no card) gets
  `devopsLane(...) = null`: it is not waited-on, so it cannot take the express slot either. There is one DevOps engineer
  per workstation, so every request on that workstation waits.
- **The workstation's shift limit.** The dispatcher's `shiftLoad` (`apps/server/src/dispatcher/dispatcher.ts:245`) counts
  every open shift of a slot kind (`SLOT_KINDS_SQL`: everything except chat and CEO), the held DevOps shift included. On a
  workstation at its limit the held shift also keeps card shifts of other cards from being dispatched, although the
  runner itself does not count it (`Supervisor.handleStart` counts only `this.active`). The Workstations page
  (`apps/server/src/queries/misc.ts:665`) shows it as a running slot too.
- **The re-ask loop that puts it back at the head.** On every reconnect `reconcileDevops`
  (`apps/server/src/runner-gateway/handlers.ts:1376`) ends every open DevOps shift that the hello does not list. A held
  shift is never listed, so it is ended `lost` -> `devopsShiftEndEvents` re-queues the request -> the request is older
  than `AGE_INTO_WAITED_MS` (30 min), so it is in the waited-on tier and at the **head** of the queue -> it is dispatched
  again before anything else -> the runner merges it into the same held item and logs "held devops.task ... still waits
  for your yes (the same request, a new shift)" (`apps/runner/src/policy/approvals.ts:208`) -> it occupies the slot again.
  That matches the owner's log lines at 03:56, 04:06, 04:42.
- **The texts.** `devopsQueuePosition` (line 221) reports the held request itself as `running` ("running now: the DevOps
  engineer is working on it"), which is wrong. While the held request is between a `lost` and its next dispatch it is
  `queued` and counted ahead of everything else ("number 2 of 2"). No text ever names the held request as the reason.

### What the server already knows

`approvals.held` (runner -> server, sent on every change and forced after each welcome; `Approvals.publish`,
`apps/runner/src/policy/approvals.ts:406`) lists exactly the items in state `held`, each with the `shiftId` of its
held `shift.start` (`HeldItemSchema.shiftId`, `packages/shared/src/protocol/security.ts:60`). The server keeps it only in
memory per connection (`RunnerConn.heldItems`, `runner-gateway/held-items.ts`). Every runner from 1.10.0 sends it, so the
server can learn "this DevOps shift is held on the workstation" **without a runner upgrade**.

### Related cards in the group

GWP-32 (cancel and retry, in build on `guildwise/gwp-32-...`) adds migration `3028_devops_cancel_retry.sql`, a
`cancelled` request status, a `devops.cancel` runner command, `requestId` on `HeldItem`, and a live `held` flag on
`DevOpsRequestDto` computed from `conn.heldItems`. A cancel ends the held shift, so it frees the slot by itself.
Its hand-over note says GWP-33 should make a held shift stop counting as an open slot in `devopsLane`/`openDevopsShifts`.
GWP-34 (re-check before running) touches `routeDevopsShift`/`heldTask`. This card does not need to change either of those.

## Options

| | A. Server reads the live `conn.heldItems` | B. Durable mark `shifts.local_hold_at`, fed by `approvals.held` (recommended) | C. New explicit runner signal (`shift.accepted { held }`) |
|---|---|---|---|
| Runner upgrade needed | no | no for the fix; a small optional hello field stops the re-ask loop | yes, for everything |
| Usable in SQL (`devopsQueuePosition(db, ...)`, `shiftLoad`, Workstations page) | no: it is in memory only, and the queue helpers take a `Queryable` | yes | yes |
| Survives a server restart or a reconnect before the first `approvals.held` | no | yes | yes |
| Covers holds while a shift is already running (`holdOutside`, `startedSent`) | yes | yes (the item leaves the list on approval) | needs a second "released" message |
| Risk | low, but the texts stay wrong | low | protocol plus runner rollout before it helps |

Changing `routeDevopsShift` (the planner's lead) does not help: the runner already does not count a held shift. The
runner decides hold or run correctly. What is wrong is how the server counts the held shift.

## Recommendation

Option B. A held DevOps shift is marked on the server (`shifts.local_hold_at`) from the runner's `approvals.held`
report. A shift marked like this:

- does not take the engineer's slot, but it closes the express slot while it is held, so an approval can never lead to
  more running DevOps shifts per engineer than today (at most two);
- does not count against the workstation's shift limit (the same rule the runner already uses);
- keeps every queued request that depends on it waiting (same card, or the same CEO job asked again);
- is named in the queue text of the work that waits for it, and only there.

Add one optional hello field, `heldShifts`, so a reconnecting runner keeps its held shifts open instead of having them
ended `lost` and dispatched again. That stops the re-ask loop that kept putting the held request back at the head.

No approval path changes. Nothing is auto-approved. The order of the other queued items stays the same (the held
request is `running`, not `queued`, so it is not in the order at all).

## Design

### Data model

New migration (the next free number after GWP-32's `3028`; the builder checks `apps/server/migrations/`):

```sql
-- A shift the runner accepted but holds until a yes on the workstation (from approvals.held): it takes no slot.
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS local_hold_at timestamptz;
CREATE INDEX IF NOT EXISTS shifts_local_hold_idx ON shifts (workstation_id) WHERE local_hold_at IS NOT NULL;
```

The name `local_hold_at` is chosen on purpose: `HELD_SQL` in `dispatcher/devops.ts` already means "waited on", which is
something else. Write a doc comment that says so.

Like `accepted_at`, this column is set by a plain `UPDATE`, not by an event: it is a live runner fact, the same kind of
fact as presence.

### Server

**1. Mark and clear: `apps/server/src/runner-gateway/local-holds.ts` (new), called from `approvalsHeld`
(`handlers.ts:1654`).**

```ts
/** approvals.held -> which open DevOps shifts of this workstation the runner holds for a local yes. */
export async function syncLocalHolds(ctx: Ctx, workstationId: string, items: HeldItem[]): Promise<boolean> {
  const ids = [...new Set(items.map((h) => h.shiftId).filter((s): s is string => !!s && UUID_RE.test(s)))];
  const now = ctx.clock.now();
  const marked = await exec(ctx.pool,
    `UPDATE shifts SET local_hold_at = $3 WHERE workstation_id = $1 AND kind = 'devops' AND status <> 'ended'
        AND local_hold_at IS NULL AND id = ANY($2::uuid[])`, [workstationId, ids, now]);
  const cleared = await exec(ctx.pool,
    `UPDATE shifts SET local_hold_at = NULL WHERE workstation_id = $1 AND local_hold_at IS NOT NULL
        AND NOT (id = ANY($2::uuid[]))`, [workstationId, ids]);
  return marked + cleared > 0; // `exec` returns the row count
}
```

When it returns true, call `ctx.services.dispatcher.trigger()`. The freed slot is used at once, without waiting for
the next tick. This covers every hold path (request, hygiene, outside, conflict, release prep is left out by
`kind = 'devops'`). It works with today's runners.

Also clear the mark in `applyShiftStarted` (`apps/server/src/commands/shifts.ts:1091`): add `local_hold_at = NULL` to
the existing `accepted_at` update. An approved held shift sends `shift.started` when it really starts. An ended shift
no longer matters, because every query also checks `status <> 'ended'`.

**2. Capacity rule: `apps/server/src/dispatcher/devops.ts`.**

- `OpenDevopsShift` gains `heldLocally: boolean`. `openDevopsShifts` selects `s.local_hold_at IS NOT NULL AS held_locally`.
- `devopsLane`:

```ts
export function devopsLane(open, req, now): 'normal' | 'express' | null {
  const running = open.filter((o) => !o.heldLocally);
  const held = open.length - running.length;
  if (running.length === 0) return 'normal';            // a held shift does not take slot 1
  if (running.length > 1 || held > 0) return null;      // no express slot while one is held: an approval adds one run
  const r = running[0]!;
  if (!req.waited || !req.cardId || req.cardId === r.cardId) return null;
  if (now.getTime() - r.startedAt.getTime() < EXPRESS_AFTER_MS) return null;
  return 'express';
}
```

  With one held shift: one other request runs (the Chromium case). After the yes there are at most two running shifts,
  the same as the express rule allows today. With two or more held shifts approved at the same moment, there can be one
  more running shift than today, for a short time. Each of those runs comes from a person's yes on the computer. The
  runner's own shift limit still refuses a start beyond the workstation's limit (`Supervisor.handleStart` -> `busy` ->
  re-queue). Note this in the code comment and in ARCHITECTURE 16.2.

- **Dependency rule** (one SQL fragment, used both by the pass and by the queue position, so the two cannot drift):

```ts
/**
 * The held request (held on the workstation for a yes) that queued request `r` depends on, or NULL: a request of the
 * same card, or the same CEO job asked again (`job_ref`). Such a request keeps waiting; any other one passes the hold.
 */
export const BEHIND_LOCAL_HOLD_SQL = `(SELECT h.id FROM devops_requests h JOIN shifts hs ON hs.id = h.shift_id
   WHERE h.devops_agent_id = r.devops_agent_id AND h.id <> r.id AND h.status = 'running'
     AND hs.status <> 'ended' AND hs.local_hold_at IS NOT NULL
     AND ((r.card_id IS NOT NULL AND h.card_id = r.card_id)
          OR (r.job_ref IS NOT NULL AND r.job_ref IN (h.id, h.job_ref)))
   ORDER BY h.created_at, h.id LIMIT 1)`;
```

  In `devopsPass`, select `${BEHIND_LOCAL_HOLD_SQL} AS behind_hold` and `continue` when it is set. Re-check it inside the
  dispatch transaction together with `HELD_SQL` (the `w` query at line 162). Leave the `ORDER BY` as it is: skipping
  keeps the order of the others.

  Why these two links only: there is no dependency field on a request today. A card's DevOps work is serial already (the
  express rule refuses a second request of the same card), and `job_ref` is the only stated link between two requests
  (`aom ceo devops --again`). The card that asked, and a card parked on the held request, already wait through
  `cards.parked_request_id` / the agent's question poll. They resume through today's paths when the request ends
  (`resumeBlockedDevopsIn`, `endDevopsShift`, the unpark pass). Nothing changes there.

**3. Workstation shift limit.** Add `takesSlotSql(alias)` next to `SLOT_KINDS_SQL`
(`apps/server/src/runner-gateway/shift-limit.ts:81`): `${SLOT_KINDS_SQL(alias)} AND ${p}local_hold_at IS NULL`. Use it
in `Dispatcher.shiftLoad` and in the Workstations page counts and holders (`queries/misc.ts:665-678`), so the server,
the runner and the page agree.

**4. Reconnect: `reconcileDevops` (`handlers.ts:1376`).** Treat shifts listed in the new hello field
`heldShifts` as known (`conn.helloHeldShiftIds`, stored next to `helloShiftIds` at `handlers.ts:1154`). A runner that
does not send the field behaves as today (its held shift ends `lost`, is dispatched again and is marked again by the
next `approvals.held`), and it no longer blocks anything while it is held.

**5. Queue position and texts (`devopsQueuePosition`, `devopsQueueText`).**

```ts
export type DevopsQueuePosition =
  | { state: 'running' }
  | { state: 'held' }                                   // new: held on the workstation for a yes
  | { state: 'needs_approval' }
  | { state: 'queued'; position: number; of: number; behind?: { requestId: string; summary: string } }
  | null;
```

- Read the request with `LEFT JOIN shifts s ON s.id = r.shift_id AND s.status <> 'ended'` and
  `${BEHIND_LOCAL_HOLD_SQL} AS behind_id`. `running` plus `s.local_hold_at` -> `{ state: 'held' }`.
- Count the position only among queued requests the dispatcher would really consider: in the `q` CTE, leave out the
  others that are behind a hold (`r.id = $1 OR ${BEHIND_LOCAL_HOLD_SQL} IS NULL`). A held request is `running`, so it is
  never counted ahead of anything.
- When this request is itself behind a hold, add `behind` (id plus summary of the held request).
- Texts:
  - held: `held on the workstation: it waits for a yes on that computer (Approvals on this computer) before the DevOps engineer starts`
    (if GWP-32 has landed, add its cancel route the way its hold texts word it).
  - behind: `waiting for DevOps request ${id.slice(0, 8)} ("${summary, one line, at most 80 characters}"), which is held on the workstation until someone says yes there`
  - otherwise unchanged ("number N of M in the DevOps queue", ...).
- The callers stay as they are: card facts (`commands/card-facts.ts:82`), `question-flow.ts:339/374/615`,
  `testing.ts:525`. Their sentence is " The DevOps request is <text>.".

**6. Optional, coordinate with GWP-32.** GWP-32's `DevOpsRequestDto.held` comes from the in-memory `conn.heldItems`.
Once this column exists, `held = shift.local_hold_at IS NOT NULL` gives the same answer and also works while the page
is rendered by a server that just restarted. Prefer the column if both have landed. The web badge (`FixWithDevOps.tsx`
`STATUS.running`) can then read "Waiting for a yes on the computer" for a held request. That change is small and
optional: the acceptance criteria are about the card text.

### Runner (small, optional for the fix, needed to stop the re-ask loop)

- `packages/shared/src/protocol/runner.ts` `HelloSchema`: add
  `heldShifts: z.array(z.uuid()).max(200).optional()`, with a doc comment ("DevOps shift starts held for a local yes; the
  server keeps them open across a reconnect"). Older servers ignore unknown keys: `msg()` builds a plain `z.object`,
  which strips them.
- `Approvals`: `heldShiftIds(): string[]` = items in state `held` whose `replay.type === 'shift.start'` and whose body
  has `kind === 'devops'`, mapped to `body.shiftId`.
- `Runner.buildHello` (`runner.ts:~2369`): `heldShifts: this.approvals.heldShiftIds()`.
- No change to `routeDevopsShift`, `heldTask` or `gateDevopsShift`. The runner already keeps held shifts out of its own
  count. Do not touch the deny route (`guildwise-runner devops deny <id>` stays the terminal route).

### Docs

- `docs/ARCHITECTURE.md` 16.2: the capacity rule. A shift held on the workstation takes no slot and no place in the
  workstation's limit; the express slot stays closed while one is held; dependent requests (same card, same job) wait.
- `apps/web/src/help/articles/devops-and-hygiene.md` "The DevOps queue": one paragraph. A request that waits for your
  yes on the computer does not hold up the others; only requests of the same card wait for it; the card says which
  request it waits for.
- A new What's new entry under `apps/web/src/whats-new/entries/` (pattern of `2026-11-14-devops-queue-and-prepared-worktrees.md`).

## Acceptance criteria -> design

| Criterion | Where |
|---|---|
| With one request held, another environment step for the same project starts and finishes | `syncLocalHolds` marks it; `devopsLane` ignores held shifts; `trigger()` dispatches at once; `shiftLoad` excludes it |
| Work that depends on the held request waits and resumes after approval | `BEHIND_LOCAL_HOLD_SQL` skip in `devopsPass`; on approval `shift.started` clears the mark, then today's same-card rule and the request's end resume it; parked cards resume as today |
| Other cards are not delayed | `takesSlotSql` in `shiftLoad`; card dispatch does not read DevOps slots |
| Queue text does not list an unrelated held request | `devopsQueuePosition`: held is `running` (not counted), others behind a hold are left out of the count, `behind` only for a real dependency |
| Tests for the non-blocking and dependent cases | below |

## Tests (unit and server world tests; no E2E)

In `apps/server/test/devops-queue.test.ts` (it already has `devopsLane` pure tests and a `FakeRunner` world). The fake
runner sends the held report with `r.send('approvals.held', { items: [{ id, kind: 'devops.task', summary, commandHash, createdAt, expiresAt, shiftId }] })`.

1. `devopsLane` pure: `[held]` -> `normal`; `[held, running]` -> null; `[running 10 min, held]` + waited other card ->
   null (no express); `[running 10 min]` unchanged (express).
2. Non-blocking: request A dispatched -> `accepted(A)` + held report -> request B (no card) -> the next pass sends
   `shift.start` for B. B is reported done while A is still `running` and held.
3. Dependent: A held for card X; request C for card X stays `queued` after passes; the queue text for C names A
   ("waiting for DevOps request <A8> ..."); A's own text is the held text; a card parked on C shows it in card facts.
4. Approval resumes: held report without A plus `started(A)` -> `local_hold_at` NULL. C still waits while A runs (same
   card). A reports done -> C is dispatched.
5. Position: queue [C (behind A), D] -> D reads "number 1 of 1".
6. Shift limit: workstation limit 1, A held -> a card shift is claimed on that workstation.
7. Reconnect: hello with `heldShifts: [A]` -> A stays open and the request stays `running`; hello without it -> A ends
   `lost` and is re-queued (today's behaviour, kept for old runners).
8. Shared: `HelloSchema` accepts and keeps `heldShifts`; runner unit test for `Approvals.heldShiftIds()`.

Leave for the testers: the UAT in the card's test plan (hold a GWP request, queue a Chromium step, watch it finish;
then approve or cancel the held one).

## Risks

- **Approval race.** Approved -> the item leaves `approvals.held` -> mark cleared -> `shift.started`. In between, the
  shift counts as running again. That is conservative: it can only delay a dispatch, never add one.
- **A held shift whose runner lost the item** (held store wiped while offline): with `heldShifts` the hello no longer
  lists it, so `reconcileDevops` ends it `lost` as today. Without a reconnect, a shift whose item disappeared has its
  mark cleared and counts like today's zombie. This is no worse than now. GWP-32's cancel is the way out.
- **More than one held request approved at once** can give one more running DevOps shift than today, for a short time
  (see the capacity rule). The runner's limit still applies.
- **Merge order.** GWP-32 touches the same files (`handlers.ts approvalsHeld`, `shifts.ts`, `devops.ts`, the shared
  protocol). Build this card after GWP-32 as the group order says, and take the next free migration number.
