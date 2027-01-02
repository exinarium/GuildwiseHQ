# GWP-694: a reserved shift for overdue BA tasks, questions and DevOps requests

## Question

When a workstation is at its shift limit and cards are queued, BA tasks, questions and DevOps requests never get a
shift. `Dispatcher.pass` (apps/server/src/dispatcher/dispatcher.ts) gives the free slots to cards first. `devopsPass`,
`questionPass` and `baTaskPass` only get what is left. How do we give this waiting work a fair share without starving
cards, without going over the owner's limit, and without changing card dispatch when nothing waits? How do we show the
owner why a BA task waits?

## Findings

1. **Order inside one pass** (`dispatcher.ts` 306-497): preferred claims, then the card loop (both gated by `full(ws)`
   and both adding to the shared `load` map), then `overflowPass`, then `devopsPass(ctx, cooling, slotsFull)`,
   `blockedQuestionPass`, `questionPass(ctx, cooling, full, endpoints)`, `baTaskPass(ctx, cooling, full, endpoints)`
   and `releasePrepTaskPass`. Each later pass gets the same `full` closure. That closure reads the `load` map, which
   `counted()` updates after each pass. So the limit is already enforced for every kind. The only problem is the order.
2. **The limit**: `slotsFull(ws)` compares `load` (from `shiftLoad`: non-ended `takesSlotSql` shifts plus the shift
   ids in the runner's fresh heartbeat) with `dispatchShiftLimit(conn)`, and also honours `busyUntil`. Any shift
   started through the same `full`/`slotsFull` gate and added to `load` can never go over the limit. The reservation
   must use these gates and must not add a slot.
3. **Each pass's own eligibility** (paused project, agent status, accounts, cap, runner version, DevOps lanes, parks,
   back-off, local holds, endpoint limits, GWP-558 "no BA" rule, 15-minute fallback) lives inside the pass. Copying
   it into a new pass would drift, so we reuse each pass and limit it to one item.
4. **Persisted wait-start columns already exist**:
   - `ba_tasks.updated_at`: set by `BaTaskQueued`, `BaTaskRequeued` and `BaTaskItemsAdded`, and nothing else while
     the task is queued. `noBaSince` (GWP-558) already starts from it.
   - `desk_items.updated_at`: `questionPass` uses it as the routed-at clock for `QUESTION_STALL_MS`.
   - `devops_requests.created_at`: the DevOps queue order and `AGE_INTO_WAITED_MS` already use it.

   The overdue rule can use these columns, so no new column is needed for the wait clock.
5. **Visibility today**: a queued `spec_card` task is visible only in the one-off `baNotice` returned by "Send to BA".
   Phase BA tasks appear on the Phase page as `kind: status` (apps/web/src/pages/Phase.tsx 170-181). The board already
   has a pattern for server-computed card notices: `boardNotices()` in apps/server/src/queries/cards.ts feeds
   `BoardCard.groupReservation`, which `GroupReservationNotice` renders in BoardView and MobileBoard. There is no
   persisted "why it waits" for a BA task. The dispatcher knows the reason only during a pass.
6. **Tests to build on**: `apps/server/test/dispatch-full.test.ts` (fake runner, `setLoad(n, limit)` inserts busy
   card shifts and sets `conn.maxShifts`). `ba-task-busy-queue.test.ts` (fake clock `w.t.clock.advance`, `keepAlive`,
   `draft()`, `hireBa()`). `dispatcher-order.test.ts` (`drain()` card order). `web/src/test/board-notices.test.tsx`.

## Options

| | Idea | Pros | Cons |
|---|---|---|---|
| A | Hold one slot back from cards (cards see `limit-1` while overdue work exists), then run the passes as today | Tiny change | The fixed pass order (DevOps, then questions, then BA) breaks "oldest first". Nothing tracks the "one reserved shift at a time" rule, so it is hard to test |
| B | Move the three passes before the card loop when work is overdue | Simple | Overdue work could take every free slot, so cards starve (breaks req. 4) |
| **C** | **A reserved sub-pass before the cards. It collects overdue items of all three kinds, sorts them oldest first, and starts each one through its own pass, limited to that item, with a gate that allows at most one reserved shift per workstation. The shift is flagged `reserved`** | Oldest first across kinds. Reuses every eligibility rule. Persisted flag makes the cap testable and survives restarts. With no overdue work it does nothing, so card dispatch is unchanged | Touches the three passes (an options argument) and needs a small migration |

## Recommendation: option C

### Behaviour

- `WAITING_WORK_PRIORITY_MS = 2 * 60_000` is one named constant in a new module
  `apps/server/src/dispatcher/waiting-work.ts`.
- **Overdue** means the item is still waiting and its wait start is older than the constant:
  - BA task: `status='queued'`, `updated_at`.
  - Question: desk item `status='open' AND routed_to='agent'` with no open shift, `updated_at`.
  - DevOps request: `status='queued'`, `created_at`.
- **Reserved sub-pass** (`reservedPass`). It runs in `Dispatcher.pass` after `endpoints` is loaded and **before** the
  preferred-claims loop:
  1. If no runner connection has a finite limit (`dispatchShiftLimit(conn) < UNLIMITED_SHIFTS`), return at once.
  2. Load `reservedOn`: the set of workstation ids with a non-ended `shifts.reserved` shift.
  3. Load the overdue candidates with one `UNION ALL` query, `ORDER BY since, kind, id LIMIT 30`. Each row is
     `{kind, id, since}`.
  4. Build a gate per workstation:
     `gate(ws) = full(ws) || reservedOn.has(ws) || !limited(ws) || (limit(ws) === 1 && lastSlotWasReserved(ws))`.
     DevOps uses `slotsFull` instead of `full`, as today (it ignores the low-disk hold).
  5. For each candidate in order, call its own pass limited to that item:
     - `baTaskPass(ctx, cooling, gate, endpoints, { only: [id], reserved: true })`
     - `questionPass(ctx, cooling, gate, endpoints, { only: [id], reserved: true })`
     - `devopsPass(ctx, cooling, gateDevops, { only: [id], reserved: true })`

     For every shift started: add its workstation to `reservedOn` and call `counted()` (the `load` map). Stop early
     when no limited, connected workstation is left with `!gate(ws)`.
  6. Wrap the whole sub-pass in `this.safely('reserved', …, [])` like the others.
- The passes after the cards stay exactly as they are (no `only`, no `reserved`). They still give spare slots to
  waiting work, as today.
- **Cap = 1 reserved shift per workstation** at a time, as the card asks.
- **Extra rule for a workstation with limit 1**: a reservation is allowed only if the last slot-taking shift started
  there was not reserved. Without this rule, nine drafts in a row would take the only slot nine times and cards would
  starve. With it, waiting work and cards alternate. Put the reason in a code comment and in the handoff.
- An unlimited workstation never reserves. The normal passes serve it as today.

### Why the limit holds

Every reserved start goes through the same `full`/`slotsFull` closure that reads `load`, and `counted()` adds it to
`load` before the card loop runs. A reserved shift uses a slot of the existing limit. It never adds one.

### Data model

New migration `apps/server/migrations/3076_reserved_shifts.sql` (check the highest number when you build; today it
is 3075):

```sql
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS reserved boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS shifts_reserved_open ON shifts (workstation_id) WHERE reserved AND status <> 'ended';
ALTER TABLE ba_tasks ADD COLUMN IF NOT EXISTS wait_reason text;       -- 'shift_limit' or NULL
ALTER TABLE ba_tasks ADD COLUMN IF NOT EXISTS wait_since timestamptz;
```

Events (packages/shared/src/events):

- `BaTaskDispatched`, `QuestionShiftDispatched` and `DevOpsShiftDispatched` each get `reserved: z.boolean().optional()`.
  Their projections (projections/phases.ts, projections/intake.ts 88, projections/devops.ts 63) write
  `shifts.reserved = payload.reserved === true` when they insert the shift row.
- New `BaTaskWaiting { taskId, reason: z.enum(['shift_limit']).nullable() }` in events/phase.ts. Its projection sets
  `wait_reason = reason` and `wait_since = CASE WHEN reason IS NULL THEN NULL ELSE COALESCE(wait_since, e.createdAt)
  END`. `BaTaskDispatched`, `BaTaskRequeued` and `BaTaskCompleted` also clear both columns.

These are event-sourced, so a rebuild gives the same answer. If a test lists every event type (rebuild or registry),
add the new event there.

### When the BA wait reason is recorded

Record it in the normal `baTaskPass` only, never in the reserved call (`opts.only` empty). For each queued task where
`anyCanWork` is true and no shift started:

- If every BA that can work the task was skipped only because `workstationFull(a.ws_id)` was true, the reason is
  `'shift_limit'`. Otherwise the reason is `null`.
- Append `BaTaskWaiting` only when the reason differs from the row's `wait_reason`.

So a task that waits a long time produces at most a few events. Leave the GWP-558 `anyCanWork`/`noBaSince` logic and
the 15-minute fallback exactly as they are.

### API and web

- `packages/shared/src/api/board.ts` `BoardCardSchema`: add
  `baWait: z.object({ reason: z.literal('shift_limit'), since: IsoTime }).optional()`. Fill it in `boardNotices()`
  (queries/cards.ts) from
  `ba_tasks WHERE card_id = ANY($1) AND kind='spec_card' AND status='queued' AND wait_reason IS NOT NULL`, and set it
  where `groupReservation` is set (around line 866).
- `CardDetailResponseSchema` (api/cards.ts): the same optional `baWait`, filled in `getCardDetail`.
- Phase task DTO (api/phases.ts 235, queries/phases.ts 194): add optional `waitReason` and `waitSince`. Phase.tsx
  appends ` (waits for a free shift since HH:MM)`.
- `apps/web/src/components/BoardCardNotices.tsx`: new `BaWaitNotice({ wait })`, `testId="ba-wait"`, level `warning`.
  - Summary: `BA task waits for a free shift since ${formatClockTime(wait.since)}`.
  - Detail: "The workstation of the BA is at its shift limit. Once the task has waited two minutes, it gets the next
    free shift before a new card."
  - Render it in BoardView (next to GroupReservationNotice, line 206), in MobileBoard (line 115 condition and list),
    and in CardDetail.

### Pass signature change (all three)

```ts
export interface WaitingWorkOpts { only?: readonly string[]; reserved?: boolean }
// questionPass(ctx, skipAgent, workstationFull, endpoints, opts: WaitingWorkOpts = {})
// baTaskPass(ctx, skipAgent, workstationFull, endpoints, opts: WaitingWorkOpts = {})
// devopsPass(ctx, skipAgent, workstationFull, opts: WaitingWorkOpts = {})
```

- `only`: add `AND (cardinality($n::uuid[]) = 0 OR t.id = ANY($n::uuid[]))` (or `d.id`, `r.id`) to the queue query.
- `reserved`: add `...(opts.reserved ? { reserved: true } : {})` to the dispatch event payload.

Existing callers pass nothing, so nothing changes for them. `baTaskPass` with `only` may skip `endStaleShifts` (the
normal call runs it anyway).

## Risks and traps

- **The `run()` loop**: `pass()` returns only card claims in `made`, so reserved starts do not keep the loop going.
  That is fine. The next trigger (`ShiftEnded`) or the 10-second timer runs it again.
- **A blocking `questionPass` side effect**: with `only`, a stalled item can still be escalated in the reserved call.
  That is harmless: it would have been escalated later in the same pass.
- **devopsPass `failRefusedRequest`** can also run in the reserved call. Harmless for the same reason.
- **One BA works one `ba_task` shift at a time.** A test with a single BA can never have two reserved BA shifts, so it
  does not prove the cap. The 10+10 test must hire at least two BAs, or mix kinds.
- **Existing tests that advance the fake clock past 2 minutes** with queued cards on a limited workstation may now see
  waiting work start first. Run the full server suite and check any order assertion that fails against this rule.
  Change such an assertion only if it pinned the starvation itself.
- **Do not count a reserved shift twice.** It already appears in `shiftLoad` as a normal slot-taking shift. `reserved`
  is only a marker.
- **Heartbeat-only ended shifts** are not counted as reserved (only `status <> 'ended'`). This can briefly allow a
  second reservation while an ended reserved shift is being cleaned up. The total stays at or under the limit, because
  `load` still counts that shift.

## Acceptance criteria mapped to the design

| AC | Covered by | Test (new file `apps/server/test/waiting-work-reserve.test.ts`, fixture like dispatch-full) |
|---|---|---|
| 1 BA: limit 2, both busy, 3 cards, BA task waited 3 min: next slot to the BA, the one after to a card | reservedPass before the card loop; `reservedOn` blocks a 2nd | `conn.maxShifts=2`, two busy card shifts, advance 3 min, end one, `runPass()` → one `ba_task` shift with `reserved=true`; end the next card shift → a card shift |
| 2 question | same, `questionPass` with `only` | same with a seeded `QuestionRaised` (dispatch-full shows how) |
| 3 DevOps | same, `devopsPass` with `only` | same with `POST /api/devops/requests` |
| 4 oldest first across kinds | one `UNION ALL … ORDER BY since` | three items with distinct wait starts (set `updated_at`/`created_at`), one free slot → the oldest kind starts |
| 5 under 2 min no priority | `WAITING_WORK_PRIORITY_MS` filter | item waited 1 min → the card gets the slot |
| 6 10 BA + 10 cards, both move, ≤1 reserved | cap per workstation, plus the limit-1 alternation | 2 BAs, limit 2 (and one run at limit 1), loop: end the oldest shift, run a pass. Assert after every step that both counts grow, `count(reserved open) ≤ 1` and running ≤ limit |
| 7 never over the limit | same gates plus `counted()` | the assertion in every test above |
| 8 no waiting work: card order unchanged | reservedPass returns early or finds nothing | write it first on the base commit: limit 2, 5 cards, `drain()` refs and per-pass counts. It must pass unchanged after the change. `dispatcher-order.test.ts` stays green |
| 9 the notice on the BA task / draft and on the card | `BaTaskWaiting` → `ba_tasks.wait_*` → `BoardCard.baWait` / card detail / phase task → `BaWaitNotice` | web: extend `board-notices.test.tsx` and render `BaWaitNotice` with a fixed ISO time, expect `BA task waits for a free shift since <formatClockTime(iso)>`. Server: a full workstation and a queued draft give `baWait` on `GET /api/projects/:id/board` and the card detail, and dispatch clears it |
| 10 existing suites pass | no signature break, optional fields | full apps/server, apps/web and apps/runner unit suites (the runner is not changed) |

## Out of scope / follow-up

- A "waits for a free shift" reason for DevOps requests in `devopsQueueText` (card facts), and for questions. The
  card allows this only "if they already have a place". `devopsQueuePosition` reads only the database and has no
  runner registry, so this would widen the change. It is filed as a backlog suggestion.
- apps/runner: no change. Its local limit enforcement stays as it is.
