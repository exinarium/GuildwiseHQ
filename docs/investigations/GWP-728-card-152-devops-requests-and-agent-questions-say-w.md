# GWP-728: DevOps requests and agent questions say when they wait for a free shift

## Question

GWP-694 made a queued BA task record and show why it waits when every BA that could work it is on a workstation at
its shift limit (`BaTaskWaiting` → `ba_tasks.wait_reason` / `wait_since` → "BA task waits for a free shift since
HH:MM"). DevOps requests and questions routed to an agent still say nothing about it. How do we give them the same
stored reason and text, without changing the queue order, the dispatch decisions or the reserved shifts?

## Findings

1. **The dispatcher already knows when a workstation is full.** `Dispatcher.pass` (dispatcher.ts 338-348) builds
   `slotsFull(ws)` (shift load from the DB + fresh heartbeat ids against `dispatchShiftLimit(conn)`, plus `busyUntil`)
   and `full(ws)` (= `slotsFull` or a low-disk hold). `devopsPass(ctx, cooling, slotsFull)` and
   `questionPass(ctx, cooling, full, endpoints)` get them as `workstationFull`. Both passes only `continue` on it today;
   nothing records it.
2. **The text cannot compute "full" by itself.** `devopsQueuePosition` (devops.ts 307) reads only the DB. Computing
   the load outside a pass would copy `shiftLoad` and the heartbeat pairing. The dispatcher is the only place that
   knows the load, so it must record the reason (R3), and the text reads what was recorded. This is exactly the
   GWP-694 split (`baTaskPass` records, queries read).
3. **The DevOps queue query only sees requests on connected workstations of active orgs, outside paused projects**
   (devops.ts 151-167). A stored reason on a request that drops out of that list (workstation goes offline, project
   paused) would never be cleared by the loop alone. `baTaskPass` does not have this problem (it evaluates every queued
   task); the question and DevOps passes do (the question query also leaves out paused projects and items with an open
   shift or consultation). So both need a small reconcile step after the loop.
4. **Order of checks today.**
   - `devopsPass` 185-209: `skipAgent || workstationFull` → park back-off → `behind_hold` → `devopsLane` →
     `mainUsable` → runner `reconciled` → `devopsPostAs` (may **fail** the request: a side effect) → dispatch tx.
   - `questionPass` 107-119: `!reachable || busy || skipAgent || workstationFull` → `endpoints.held` →
     `agentCapBlocked` → runner `reconciled` → dispatch tx (which also refuses when the agent already has an open
     `question` shift).
   All checks before `devopsPostAs` / the dispatch tx are pure or read-only, so they can run for a full workstation
   too without changing any decision.
5. **Where the waiting state is shown today.**
   - DevOps request: `devopsQueueText` / `devopsQueueSentence`, used by card facts (`environment.devopsRequest.queue`,
     card-facts.ts 127-129), `convertWaitingQuestion` (question-flow.ts 518), `environmentQuestionAnswered`
     (env-questions.ts 255) and `environmentNotReadyEvents` (testing.ts 563). `RunnerHandlers.rpc` reaches these only
     through `cardFactsRpc` and the report handlers; it needs no change of its own. The web DevOps panel shows only a
     `queued` badge, no queue text.
   - Question routed to an agent: it has no waiting text anywhere today. What shows it: card facts `blockers[]`
     (kind, title, status) for an agent, and the board's `BlockedReasonNotice` ("Blocked: <title>", BoardView and
     MobileBoard) for the owner. `question.status` (runner `aom question --wait`) returns state/title only and the
     runner prints nothing about it. `apps/web/src/lib/discovery.ts` `waitingText` is about discovery sessions, not
     desk questions: no change there.
6. **Clocks that must not move.** `desk_items.updated_at` is the question stall clock (`QUESTION_STALL_MS`,
   `BLOCKED_QUESTION_ESCALATE_MS`) and the GWP-694 overdue clock; `devops_requests.created_at` is the queue order and
   the overdue clock. The new projections must write only `wait_reason` / `wait_since` (as `BaTaskWaiting` does).
7. Highest migration today: `3077_*`. `docs/ARCHITECTURE.md` line 941 lists `BaTaskWaiting` in the events table.

## Options

| | Idea | Pros | Cons |
|---|---|---|---|
| A | Compute "full" at read time in `devopsQueuePosition` from the registry + a copy of `shiftLoad` | No new events | Copies the load rule (drifts), nothing persisted, fails R3 (rebuild, `wait_since`) |
| **B** | **The passes record `DevOpsRequestWaiting` / `QuestionWaiting` on change (GWP-694 pattern), plus a reconcile step; the text reads the stored reason; `devopsQueuePosition` takes the registry to confirm the workstation is still connected and limited** | Same mechanism as BA tasks, survives a rebuild, `wait_since` stable, read side stays a cheap DB read, registry passed in (R4) and testable | Two events, one migration, clears in every status-changing projection |
| C | Only an in-memory map in the dispatcher | Small | Lost on restart and rebuild; fails R3 |

## Recommendation: option B

### Data model

New migration `apps/server/migrations/3078_shift_limit_waits.sql` (take the next free number when you build):

```sql
-- Why a queued DevOps request / an open question routed to an agent waits ('shift_limit': it is next to start and its
-- workstation is at its shift limit) and since when (GWP-694 pattern, set by the dispatcher through events).
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS wait_reason text;
ALTER TABLE devops_requests ADD COLUMN IF NOT EXISTS wait_since timestamptz;
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS wait_reason text;
ALTER TABLE desk_items ADD COLUMN IF NOT EXISTS wait_since timestamptz;
```

### Events (packages/shared)

- `events/devops.ts`, next to `DevOpsRequestRequeued`:
  `defineEvent('DevOpsRequestWaiting', z.object({ requestId: Id, reason: z.enum(['shift_limit']).nullable() }))`
  Stream `streamId.thread(requestId)`, scope `orgScope(org_id)` (as `DevOpsShiftDispatched`).
- `events/intake.ts`, next to `QuestionShiftDispatched`:
  `defineEvent('QuestionWaiting', z.object({ deskItemId: Id, reason: z.enum(['shift_limit']).nullable() }))`
  Stream `streamId.desk(deskItemId)`, scope `orgScope(item.org_id)`.
- Add both to the shared event parse tests (see how `packages/shared/test/phases.test.ts` covers `BaTaskWaiting`) and
  two rows to the events table in `docs/ARCHITECTURE.md` (next to `BaTaskWaiting`, line 941).

### Projections

Same SQL as `BaTaskWaiting` (projections/phases.ts 547-556), and **nothing else** (no `updated_at`):

```ts
// projections/devops.ts
DevOpsRequestWaiting: async (tx, e) => {
  const p = (e.event as EventOf<'DevOpsRequestWaiting'>).payload;
  await exec(tx,
    `UPDATE devops_requests SET wait_reason=$2::text,
            wait_since = CASE WHEN $2::text IS NULL THEN NULL ELSE COALESCE(wait_since, $3) END
      WHERE id=$1`, [p.requestId, p.reason, e.createdAt]);
},
// projections/intake.ts (or desk.ts): QuestionWaiting, the same on desk_items by deskItemId.
```

Clearing (R3, AC2, AC4): add `wait_reason=NULL, wait_since=NULL` to every projection UPDATE that changes the row's
state:

- `devops_requests` in projections/devops.ts: `DevOpsShiftDispatched` (88), `DevOpsApprovalNeeded` (107),
  `DevOpsApprovalResolved` (161), `DevOpsRequestRequeued` (217), `DevOpsRequestCompleted` (231, covers done and
  failed, including `failDevopsRequestEvents`), `DevOpsRequestCancelled` (248), `DevOpsRequestRetried` (308) and
  `DevOpsRequestReopened` (322).
  `grep -n "UPDATE devops_requests" apps/server/src/projections` must show no status-changing UPDATE without it.
- `desk_items`: `QuestionShiftDispatched` (projections/intake.ts 88: add one
  `UPDATE desk_items SET wait_reason=NULL, wait_since=NULL WHERE id=$1`), `QuestionEscalated` (desk.ts 260: the
  routed agent changes), `QuestionAnswered` (278), the status update at 297, the two `superseded` updates (343, 373)
  and desk-attention.ts 93. Rule: every UPDATE that sets `desk_items.status`, `routed_to` or `routed_agent_id`.

Both events are event-sourced, so `rebuildProjections` gives the same `wait_reason` and `wait_since` (the projection
takes `e.createdAt` of the first non-null event).

### Recording in the dispatcher (R3, R5, R6)

Recorded only in the **normal** pass (`opts.only` empty), never in the reserved call, as for BA tasks. "Next to start
and the only blocker is the full workstation" means: the item passes every other check the pass makes before it
would dispatch, and it is the first such item of its agent in the pass order. All extra checks are read-only; the
dispatch path for a workstation that is not full is the same code in the same order.

`devopsPass` (sketch):

```ts
const normal = (opts.only ?? []).length === 0;
const shiftWaits = new Set<string>();   // request ids held back only by a full workstation
const nextOf = new Set<string>();       // DevOps engineers whose next request was found in this pass
for (const r of queued) {
  if (skipAgent(r.devops_agent_id)) continue;
  const full = workstationFull(r.workstation_id);
  if (full && !normal) continue;                       // reserved call: exactly as today
  // park, behind_hold, devopsLane, mainUsable, reconciled: unchanged lines, unchanged order
  ...
  if (full) {                                          // would start now if a slot were free
    if (!nextOf.has(r.devops_agent_id)) { nextOf.add(r.devops_agent_id); shiftWaits.add(r.id); }
    continue;                                          // before devopsPostAs: never fail a request here
  }
  // devopsPostAs, dispatch tx: unchanged
}
if (normal) await reconcileDevopsWaits(ctx, shiftWaits);
```

`questionPass` (sketch):

```ts
const full = workstationFull(r.ws_id);
if (!reachable || busy.has(r.routed_agent_id) || skipAgent(r.routed_agent_id) || (full && !normal)) continue;
if (endpoints.held(r.ws_id, ident)) continue;          // unchanged order from here
if (await agentCapBlocked(...)) continue;
const conn = ctx.services.runners.get(r.ws_id);
if (!conn || !conn.reconciled) continue;
if (full) {
  // The agent must not already be in a question shift (the dispatch tx refuses that): another cause.
  const inShift = await one(ctx.pool,
    `SELECT 1 FROM shifts WHERE agent_id=$1 AND kind='question' AND status <> 'ended' LIMIT 1`, [r.routed_agent_id]);
  if (!inShift && !nextOf.has(r.routed_agent_id)) { nextOf.add(r.routed_agent_id); shiftWaits.add(r.id); }
  continue;
}
// dispatch tx: unchanged
...
if (normal) await reconcileQuestionWaits(ctx, shiftWaits);
```

Note: when the workstation is full, `endpoints.held` / `agentCapBlocked` now also run for that item (read-only, the cap
check is cached per pass). The workstation stays full for the rest of the pass (`load` only grows, `busyUntil` does
not change), so no later item of that agent could start either: the decisions are the same.

Reconcile (one per pass, after the loop), the same shape for both:

```ts
async function reconcileDevopsWaits(ctx: Ctx, waits: Set<string>): Promise<void> {
  const list = await rows(ctx.pool,
    `SELECT id, org_id, wait_reason FROM devops_requests
      WHERE status='queued' AND (wait_reason IS NOT NULL OR id = ANY($1::uuid[]))`, [[...waits]]);
  for (const r of list) {
    const want = waits.has(r.id) ? 'shift_limit' : null;
    if ((r.wait_reason ?? null) !== want) await recordDevopsWait(ctx, r, want);
  }
}
```

`recordDevopsWait` / `recordQuestionWait` copy `recordWait` in ba-tasks.ts 287-307: `withAppendTx`, re-read the row
`FOR UPDATE` with `status='queued'` (questions: `status='open' AND routed_to='agent'`), return when the stored reason
already equals the new one, else append the event. The question reconcile selects
`FROM desk_items WHERE status='open' AND (wait_reason IS NOT NULL OR id = ANY($1))`. So an event is written only on a
change, and `wait_since` stays put over any number of passes while the cause lasts (AC6).

Low-disk note: questions get `full` (which includes a low-disk hold), DevOps gets `slotsFull`, exactly as today. A
question on a workstation held for low disk is therefore recorded as `shift_limit`, the same as BA tasks since
GWP-694. Do not add a separate gate for it in this card.

### Read side and texts

A small new module `apps/server/src/dispatcher/shift-wait.ts` holds the wording so both kinds say the same:

```ts
/** "12 minutes", "less than a minute", "2 hours 5 minutes". */
export function waitedText(ms: number): string
/** 'waits for a free shift on workstation "devbox", which is at its shift limit (waiting 12 minutes, since 14:05 UTC)' */
export function freeShiftWaitText(w: { workstation: string; since: Date; now: Date }): string
```

The time is `since` in UTC as `HH:MM UTC` (agents read these texts; there is no viewer time zone on the server).

**DevOps (R1, R4).**

```ts
export interface RunnerLookup { get(workstationId: string): RunnerConn | undefined }   // RunnerRegistry fits

export type DevopsQueuePosition =
  | ...
  | { state: 'queued'; position: number; of: number; behind?: {...};
      /** Next to start and its workstation is at its shift limit (stored by the dispatcher). */
      shiftWait?: { workstation: string; since: Date; now: Date } }

devopsQueuePosition(db, requestId, opts: { asWaited?: boolean; now?: Date; runners?: RunnerLookup })
```

- The first query also selects `r.workstation_id, r.wait_reason, r.wait_since, w.name AS workstation_name`
  (`LEFT JOIN workstations w ON w.id = r.workstation_id`).
- Set `shiftWait` only when all of: `state` is `queued`, no `behind`, `wait_reason = 'shift_limit'`,
  `wait_since` set, and `opts.runners` confirms the workstation: `conn` exists and
  (`dispatchShiftLimit(conn) < UNLIMITED_SHIFTS` or `conn.busyUntil > now`). The registry check keeps a stale stored
  reason (workstation gone, owner just set Unlimited) from showing between two passes. Leave the key out entirely
  otherwise, so every existing `toEqual` in devops-queue.test.ts stays green.
- `devopsQueueText`: for a queued position with `shiftWait`:
  `number 1 of 2 in the DevOps queue and ${freeShiftWaitText(shiftWait)}`. Every other branch is unchanged, byte for
  byte (R5).
- `devopsQueueSentence(db, requestId, opts)`: passes `opts` through (it already does).
- Callers pass `runners: ctx.services.runners`: card-facts.ts 128, question-flow.ts 518, env-questions.ts 255,
  testing.ts 563. Keep `runners` optional in the type (absent = today's text) so the existing tests need no change; a
  grep for `devopsQueuePosition(` / `devopsQueueSentence(` in `apps/server/src` must show it on every call.
  Do not read the registry through a global.

**Question (R2).**

- Card facts (card-facts.ts 116-122, 195-201): select `d.wait_reason, d.wait_since, d.routed_to, d.status` and the
  routed agent's workstation name (`LEFT JOIN agents a ON a.id = d.routed_agent_id LEFT JOIN workstations w ON
  w.id = a.workstation_id`). When `status='open' AND routed_to='agent' AND wait_reason='shift_limit'`, add
  `waiting: freeShiftWaitText({ workstation, since: wait_since, now: ctx.clock.now() })` to that blocker. No key
  otherwise (R5).
- Board: `BlockedReasonSchema` (packages/shared/src/api/board.ts 39) gets `wait: BaWaitSchema.optional()` (same shape
  `{ reason: 'shift_limit', since }`; widen the doc comment of `BaWaitSchema` to say it is the shared wait shape).
  `boardNotices()` (queries/cards.ts ~521) selects `d.status, d.routed_to, d.wait_reason, d.wait_since` and sets
  `wait` on the reason it keeps (the first item) under the same condition.
- Web `BlockedReasonNotice` (apps/web/src/components/BoardCardNotices.tsx 36): with `reason.wait`, the summary becomes
  `Blocked: ${title}${more} (waits for a free shift since ${formatClockTime(reason.wait.since)})` and the detail
  "The question is with an agent whose workstation is at its shift limit. It starts when a shift is free there."
  (and no "Answer on the desk" link: the item is not on the desk). Without `wait`: exactly today's output.

Out of this card (backlog suggestion, filed): the same note on the web DevOps panel and on the card page's blocker
list, and a line in `aom question --wait` (needs a runner change).

## Files to change

| Area | File |
|---|---|
| Migration | `apps/server/migrations/3078_shift_limit_waits.sql` (new) |
| Events | `packages/shared/src/events/devops.ts`, `packages/shared/src/events/intake.ts`, shared event tests |
| Projections | `apps/server/src/projections/devops.ts`, `intake.ts`, `desk.ts`, `desk-attention.ts` |
| Dispatcher | `apps/server/src/dispatcher/devops.ts` (pass, record, reconcile, position, text), `questions.ts` (pass, record, reconcile), `shift-wait.ts` (new) |
| Callers | `apps/server/src/commands/card-facts.ts`, `question-flow.ts`, `env-questions.ts`, `testing.ts` |
| Board | `packages/shared/src/api/board.ts`, `apps/server/src/queries/cards.ts`, `apps/web/src/components/BoardCardNotices.tsx` |
| Docs | `docs/ARCHITECTURE.md` events table |

No change to: `dispatcher.ts`, `waiting-work.ts` (`reservedPass`), `shift-limit.ts`, the queue ORDER BY, `devopsLane`,
`HELD_SQL`, `BEHIND_LOCAL_HOLD_SQL`, apps/runner.

## Risks and traps

- **Do not touch `updated_at`** in the two new projections (question stall clock, overdue clocks). `created_at` of a
  request is never written.
- **Never call `devopsPostAs` / `failRefusedRequest` for a full workstation**: today a full workstation skips before
  it; keep it that way (the `if (full) … continue` sits before it).
- **Reserved call**: `reservedPass` calls both passes with `only`. They must skip on `full` at once and never record or
  reconcile (a reconcile there would clear reasons for everything not in `only`).
- **Stale reasons**: the reconcile clears a reason when the request/question drops out of the pass (offline
  workstation, paused project, open consultation). Test it.
- **Express lane**: with the engineer's one shift running, the express candidate (not the queue head) is the one that
  "would start", so it carries the reason. That is correct: it is next to start.
- **`dispatchShiftLimit` import** into dispatcher/devops.ts from runner-gateway/shift-limit.ts: no cycle (shift-limit
  imports only types and db helpers).
- **E2E specs**: none under `e2e/**` asserts "in the DevOps queue" or the board's "Blocked: <question>" notice
  (`ci-gate-two-repos.spec.ts` matches "Blocked: CI failing in core", an environment banner, not touched). The texts
  only grow when a workstation is full, so no spec change is needed.

## Acceptance criteria mapped to the design and tests

New server test file `apps/server/test/shift-limit-waits.test.ts`, fixture copied from
`waiting-work-reserve.test.ts` (`fill(n, limit)`, `step(limit)`, `devopsRequest()`, `question()`, `keepAlive`).

| AC | Design | Test |
|---|---|---|
| 1 DevOps request next in queue on a full workstation shows the reason with the wait time | `devopsPass` records `DevOpsRequestWaiting`; `devopsQueuePosition` + registry → `shiftWait`; `devopsQueueText` | `fill(1,1)`, a DevOps request, `step(1)`: row has `wait_reason='shift_limit'`, `wait_since` set; advance the clock 12 min; `devopsQueueText(await devopsQueuePosition(pool, id, { now, runners }))` equals `number 1 of 1 in the DevOps queue and waits for a free shift on workstation "<name>", which is at its shift limit (waiting 12 minutes, since HH:MM UTC)`; `devopsQueueSentence` has the same tail; card facts `environment.devopsRequest.queue` of a card parked on it (via the RPC as devops-queue.test.ts does) contains it. Unit tests for `waitedText` (0 s, 1 min, 59 min, 125 min) |
| 2 cleared on start, on cancel, on fail | projections clear on `DevOpsShiftDispatched`, `DevOpsRequestCancelled`, `DevOpsRequestCompleted` | end the filler shift, `step(1)`: request `running`, `wait_reason`/`wait_since` null, text `running now: …`. Second request: record a wait, cancel via the API → cleared. Third: record, fail (`failDevopsRequestEvents` / completed `failed`) → cleared. Stale: record a wait, set the workstation offline, `runPass()` → cleared by the reconcile |
| 3 held / needs approval / behind another keep today's text, no reason stored | only the first request per engineer that passes every other check is recorded; position only sets `shiftWait` for queued, not behind | full workstation and: (a) a request behind a held one (`BEHIND_LOCAL_HOLD_SQL`, see devops-queue.test.ts 721-785) → text unchanged, `wait_reason` null; (b) `needs_approval` → `waiting for an approval before the DevOps engineer goes on`, null; (c) a running held shift → `held on the workstation: …`; (d) the second queued request of the same engineer → `number 2 of 2 in the DevOps queue`, null. Also: with no `runners` passed the text is today's text even when a reason is stored |
| 4 question on a full workstation shows it; cleared on start and on end | `questionPass` records `QuestionWaiting`; card facts blocker `waiting`; board `blockedReason.wait` | `fill(1,1)`, a blocking question routed to an agent on that workstation holding a card, `step(1)`: `desk_items.wait_reason='shift_limit'`; card facts blocker has `waiting` with the same wording; board card `blockedReason.wait` = `{reason, since}`. End the filler, `step(1)` → question shift starts, cleared, no `waiting`/`wait`. Again, then answer the question → cleared; again, then escalate (`escalateStalled`) → cleared |
| 5 question for another cause keeps today's text | read side shows it only with the stored reason; recorder skips other causes | agent in another question shift (busy), agent offline, endpoint held, workstation not full: no reason stored, blocker has no `waiting`, board has no `wait`. Web: `BlockedReasonNotice` without `wait` renders exactly today's summary, detail and link |
| 6 same after a rebuild; `wait_since` stable | event-sourced columns; record only on change | three `step(1)` passes with clock advances: `wait_since` unchanged and the count of `DevOpsRequestWaiting` / `QuestionWaiting` events stays 1 each. Then `rebuildProjections(pool, store, now)`: both rows have the same `wait_reason` and `wait_since` as before. Seed-level: add `DevOpsRequestWaiting` (set, then null) and `QuestionWaiting` to a rebuild test, as phases-rebuild.test.ts 141/247-250 does for `BaTaskWaiting` |
| 7 order, dispatch, reserved count unchanged | dispatch code paths untouched; extra checks read-only; reserved call skips at once | the whole existing `waiting-work-reserve.test.ts`, `devops-queue.test.ts`, `dispatch-full.test.ts`, `dispatcher-order.test.ts` pass with no change to their expectations. Add one: two DevOps requests and a question on a limit-2 workstation with one free slot → the same request starts as on the base commit, and the per-pass shift counts are the same |
| 8 suites, types, lint | | `pnpm` server and web unit suites, `tsc` and biome over the repo |

Web test: extend `apps/web/src/test/board-notices.test.tsx`: `BlockedReasonNotice` with `wait` renders
`Blocked: <title> (waits for a free shift since <formatClockTime(iso)>)` and no desk link; without `wait` the existing
assertions hold.
