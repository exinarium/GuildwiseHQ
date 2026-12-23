# GWP-558: queued BA tasks wait for a busy BA; the "no BA was available" fallback only when no BA can work

## Question

When many drafts wait to be specified by one BA, the drafts at the back of the queue give up after about 15 minutes
("no BA was available to complete it", a Desk item) even though the BA is working through the queue. How do we keep
queued BA tasks waiting while a BA can work, and run the fallback only when no BA can work (none hired, all paused,
every BA's computer offline), with the wait measured from when that began?

## Findings

### Where the 15 minutes come from

`apps/server/src/dispatcher/ba-tasks.ts`, `baTaskPass` (lines 152-162):

```ts
const stalled =
  t.kind !== 'batch_intake' && now.getTime() - new Date(t.updated_at).getTime() > BA_TASK_STALL_MS;
if (bas.length === 0 || t.attempts >= BA_TASK_MAX_ATTEMPTS || stalled) {
  ... runBaTaskFallback(ctx, tx, cur)
  continue;
}
```

- `BA_TASK_STALL_MS = 15 * 60_000` (`packages/shared/src/phases/index.ts:338`). It is only used here.
- `t.updated_at` is set when the task is queued (`BaTaskQueued`), dispatched, requeued (`BaTaskRequeued`) or
  completed (`apps/server/src/projections/phases.ts`). A task that waits behind a BA busy with other tasks is never
  touched, so after 15 minutes it is "stalled" and falls back. With one BA and 20 drafts, every draft the BA cannot
  reach within 15 minutes of its queueing gets the Desk item. That is the reported bug.
- `stalled` is checked before the dispatch loop, regardless of why the task was not dispatched: busy BA, BA offline,
  account limited, all treated alike.

### Who counts as a BA today

There are three notions in the code:

| Where | Rule | Used for |
|---|---|---|
| `hasActiveBa` (`commands/spec-card.ts:92`) | agent of the org, `role_key='ba'`, `status='active'`, not devops. **Paused BAs count. Online is not checked.** | Whether to queue a task at all (`queueCompletion`, `sendWebhookDraftToBa`, `canSendCardToBa`, `sendBacklogItem` in backlog.ts:615, `needs-split.ts:225/361`). |
| `baTaskAgentEligibleSql` (`dispatcher/ba-agent-sql.ts`) | active, **not paused**, not devops, on an active workstation of an active user serving the org, allowed on the project, user a project member. | The `bas` candidate list in `baTaskPass`; `scopingPlan`. Documented as "one definition for the dispatcher and for the scoping plan". |
| `reachable` in the dispatch loop | `ws.connected && last_seen_at > now - 45 s && account !== null` | Whether a candidate can be given the task now. |

Consequences today:

- No BA hired, or all BAs paused, or none allowed on the project: `bas.length === 0`, the fallback fires **at once**
  (test `ba-tasks.test.ts` "with no BA hired the report is posted at once").
- BAs hired but every computer offline: the task waits 15 minutes from `updated_at`, then falls back (test
  `ba-tasks.test.ts` "a BA that is offline waits for it for 15 minutes").
- BA online but busy: also falls back after 15 minutes (the bug).

### Timestamps we already have

- `agents.paused_at` is set from the `AgentPaused` event's `createdAt` (server clock) and cleared on `AgentResumed`
  and `AgentRetired` (`projections/ceo.ts:467-487`).
- `workstations.last_seen_at` is updated on every runner heartbeat with `ctx.clock.now()`
  (`runner-gateway/handlers.ts:1732`) and on hello. An offline computer's `last_seen_at` is the moment it was last
  seen, so "offline since" is `last_seen_at`.

So "since when can no BA work" can be **derived** from current rows, with no new column and no event:

```
noBaSince = max(t.updated_at, max over candidate BAs of their unable-since)
  unable-since(paused BA)  = paused_at
  unable-since(offline BA) = last_seen_at (if any)
```

This is exact for the cases the card names. Example: BA offline at 10:00, back at 10:10 (task stays queued, BA can
work), offline again at 10:12 → `last_seen_at` 10:12 → fallback at 10:27. Same for pause/resume/pause via
`paused_at`. Taking the max with `t.updated_at` keeps today's behaviour for a task queued while the BA was already
offline (the existing offline test: wait 15 minutes from queueing).

### Fallback per task kind (`runBaTaskFallback`, `commands/ba-tasks.ts:468`)

All kinds go through the one decision in `baTaskPass`, so fixing the decision fixes them all: `spec_card`
(`runSpecCardFallback`, Desk item via `needsSpecifyingItem` or `needsSplitBaFailedIn`), `mail_reply_draft`,
`release_changelog` (legacy), reporter review tasks, `phase_report`, `followups_brief`, `followup_custom`, and
`batch_intake`. None of the fallback bodies has its own timer; nothing in them needs to change.

`batch_intake` is already exempt from the time rule (a batch waits for its BA however long) and only falls back when
`bas` is empty. See the exceptions below.

## Options

### A. Persist a "no BA since" timestamp on `ba_tasks`

New column set by the dispatcher when it first sees no capable BA, cleared when one appears. Precise, but `ba_tasks` is
an event projection: a column written outside events is lost on a projection rebuild, or needs a new event
(`BaTaskNoBaSince`?) appended on every pass transition. More moving parts, a migration, and event noise.

### B. In-memory map in the dispatcher

Lost on restart (the wait restarts: safe but imprecise), awkward because `baTaskPass(ctx, ...)` is a free function and
tests call it directly. Not recommended.

### C. Derive from `paused_at` / `last_seen_at` / `updated_at` (recommended)

No schema, no event, rebuild-safe, exact for pause and offline, and it keeps today's behaviour for the cases the card
does not change. The only cost is that the candidate query must also return paused BAs.

### Where "can work" lives

The card asks to reuse or extend `hasActiveBa` rather than add a second definition. Extending `hasActiveBa` itself
with "not paused and online" would be wrong for its callers: they decide whether to **queue** a task. A BA whose
laptop is closed for five minutes must still get drafts queued (the dispatcher waits for it), not have every draft
turned into "no BA to write it, recommend hiring a BA" at once. That would make the bug worse in a different place.

So the definitions stay layered, each built on the one below, with no new SQL definition:

- **hired** = `hasActiveBa` (unchanged; org-level, used to decide whether to queue). Add a doc comment saying it means
  "hired", not "can work now", and that the dispatcher decides availability.
- **eligible** = `baTaskAgentEligibleSql` (the existing single dispatcher definition), extended with an option to
  include paused agents.
- **can work** = eligible, not paused, computer online (and the task-specific checks below), computed in one place in
  the dispatcher.

## Recommendation (the design)

### 1. `apps/server/src/dispatcher/ba-agent-sql.ts`

Add an option so the dispatcher can see paused BAs (it needs them to know a BA is hired and when it was paused). The
default stays as today, so `scopingPlan` and every other caller is unchanged.

```ts
export function baTaskAgentEligibleSql(args: {
  org: string; project: string; orgLevel: string;
  /** Paused agents too: the BA task dispatcher counts a paused BA as hired but unable to work. */
  includePaused?: boolean;
}): string {
  return `a.org_id = ${args.org} AND a.status = 'active'${args.includePaused ? '' : ' AND a.paused_at IS NULL'} AND NOT a.is_devops
          ...`;
}
```

### 2. `apps/server/src/dispatcher/ba-tasks.ts`, `baTaskPass`

Restructure the per-task decision. The queue order, one task at a time per BA, the `busy` set, the `FOR UPDATE`
transaction and the dispatch event stay exactly as they are.

1. Query `bas` with `includePaused: true`. Order: add `(a.paused_at IS NULL) DESC` is not needed because paused rows
   are skipped in the loop, but it does no harm.
2. Immediate fallback stays for:
   - `bas.length === 0` (none hired / none eligible for the project: today's behaviour, wait zero);
   - `t.attempts >= BA_TASK_MAX_ATTEMPTS` (two failed attempts: not an availability question, unchanged);
   - `batch_intake` only: no **unpaused** candidate (today paused BAs were not in `bas`, so keep that exact rule for
     batches).
3. Remove the up-front `stalled` check. In the dispatch loop, split the existing `continue` reasons into two groups and
   track whether any candidate **can work**:

   | Group | Checks (existing code, reordered) | Effect |
   |---|---|---|
   | cannot work | `a.paused_at`; not `connected` or `last_seen_at <= onlineSince`; `account === null`; `agentCapBlocked`; runner too old for needs-split / scoping; scoping vault required and missing | `continue` without setting `anyCanWork` |
   | can work but busy now | `busy.has(a.id)`, `skipAgent(a.id)` (rejection cooldown), `workstationFull(a.ws_id)`, `endpoints.held(...)`, runner conn missing or not reconciled, open `ba_task` shift found in the tx | set `anyCanWork = true`, then `continue` |

   Put the cannot-work checks first, then `anyCanWork = true`, then the busy checks, then dispatch (unchanged).
   Note `account` is needed by `endpoints.held` and the cap check; compute it first as today.
4. After the loop, when the task was not dispatched and `!anyCanWork` and `t.kind !== 'batch_intake'`:

   ```ts
   const since = noBaSince(t, bas, onlineSince); // max(updated_at, paused_at, last_seen_at of offline BAs)
   if (now.getTime() - since.getTime() > BA_TASK_STALL_MS) {
     await withAppendTx(ctx.pool, async (tx) => {
       const cur = await one(tx, `SELECT * FROM ba_tasks WHERE id=$1 AND status='queued' FOR UPDATE`, [t.id]);
       if (cur) await runBaTaskFallback(ctx, tx, cur);
     });
   }
   ```

   ```ts
   /** When the last BA that could take the task stopped being able to: the fallback wait runs from here. */
   function noBaSince(t: Row, bas: Row[], onlineSince: Date): Date {
     let since = new Date(t.updated_at);
     for (const a of bas) {
       const offline = !a.connected || !a.last_seen_at || new Date(a.last_seen_at) <= onlineSince;
       const at = a.paused_at ? new Date(a.paused_at) : offline && a.last_seen_at ? new Date(a.last_seen_at) : null;
       if (at && at > since) since = at;
     }
     return since;
   }
   ```

   When `anyCanWork` is true the task simply stays queued: no time limit, no Desk item.
5. Update the doc comment above `cancelQueued` / `baTaskPass` ("A task nobody takes (no BA hired, none online for 15
   minutes, two failed attempts)") to the new rule: no BA hired → at once; BAs hired but none can work (paused,
   offline, no usable account) → 15 minutes from when the last one stopped being able to; a busy BA → the task waits;
   two failed attempts → at once.
6. Optional: rename nothing. `BA_TASK_STALL_MS` keeps its value; its doc comment in `packages/shared/src/phases/index.ts`
   should say it is the wait after no BA can work, not a queue time limit.

### 3. `apps/server/src/commands/spec-card.ts`

`hasActiveBa` unchanged in behaviour. Add a doc comment: "A BA is hired in the organization (paused or offline BAs
count): whether to queue a BA task. Whether one can work now is the BA task dispatcher's call (`baTaskPass`)."
`runSpecCardFallback` and `needsSpecifyingItem` unchanged: the Desk item text and form stay as they are (requirement:
keep its text and form). Its doc comment "No BA took the task in time" can become "No BA could work for the fallback
wait, or it failed twice".

### 4. `docs/design/phases.md` (A12, line 770)

"With no BA, or no BA within 15 minutes" → "With no BA hired, or no BA able to work (paused or offline) for 15
minutes, or two failed attempts, the server posts template reports. A BA busy with other BA tasks is waited for."

### Exceptions to record in the card thread (requirement 3 / AC 5)

- `batch_intake`: keeps its own rule. It never had a time fallback (a batch waits for its BA) and falls back only when
  no unpaused eligible BA exists. Unchanged on purpose: changing it would fail whole batches after 15 minutes of an
  offline laptop.
- Task-specific "cannot work" reasons with no timestamp (no usable Claude/provider account for the project, provider
  monthly cap reached, runner too old for needs-split or repository scoping, no workstation reaching the project vault
  for full scoping): these still use the 15-minute wait from `updated_at`, as today. They are not a busy BA; they can
  last indefinitely, and without a time limit the draft would never reach the owner. The builder should name them in
  the thread when handing off.
- `attempts >= BA_TASK_MAX_ATTEMPTS`: unchanged (failed attempts, not availability).

### Risks

- **A task that now waits forever.** Only while some BA is online, unpaused, has an account and passes the task
  checks; i.e. while it really can work. A BA stuck in a never-ending shift is ended by `endStaleShifts`
  (`BA_TASK_MAX_SHIFT_MINUTES` + 10 minutes) and its task requeued, so the queue keeps moving.
- **`workstationFull` forever.** A computer at its shift limit counts as busy, so BA tasks wait while card shifts run.
  That matches "a busy BA is not a missing BA". GWP-557 (same group) changes how a full computer is offered shifts; it
  touches `workstationFull` callers in the dispatcher. Keep `workstationFull` in the "busy" group so both cards agree.
- **Paused BAs now wait 15 minutes** instead of falling back at once. This is what AC 3/4 ask. No existing test pauses a
  BA and expects an immediate BA-task fallback (searched `apps/server/test`).
- **Performance**: account and cap checks now run for busy BAs too (before, `busy.has` skipped them). `capCache`
  caches the cap state; the number of BAs per org is small.
- **Heartbeats in tests**: the fake clock does not move `last_seen_at`. A test that advances the clock past 45 s must
  send `r.heartbeat()` afterwards, or the BA looks offline.

## Acceptance criteria mapped to the design

| AC | How the design meets it | Test (new, `apps/server/test/ba-task-busy-queue.test.ts` suggested; own `createWorld`) |
|---|---|---|
| 1. 20 drafts, one active BA slower than 15 minutes, all specified, no Desk item | Busy BA sets `anyCanWork`; no time fallback | Hire one BA, queue 20 `spec_card` tasks (CEO `intake` action as in `spec-card-dropped.test.ts`, or POST send-to-BA). Loop: `dispatcher().run()`, take the `ba_task` shift, `clock.advance(60_000)`, `r.heartbeat()`, report `spec_card` outcome, end. Total > 15 minutes. Assert 20 cards specified, all tasks `done`, no Desk item whose text contains "no BA was available". |
| 2. No BA hired raises the Desk item | `bas.length === 0` → fallback (wait zero, today's behaviour) | No BA, a draft with a `spec_card` task inserted (queueCompletion does not queue with no BA, so seed the task or retire the BA after queueing); `clock.advance(16 min)`; pass; assert the needs-specifying Desk item. |
| 3. All paused / all offline raise it | Paused or offline BA = cannot work; fallback after 15 minutes from `max(updated_at, paused_at / last_seen_at)` | Paused: pause the BA (`POST /api/agents/:id/pause`), queue a draft, advance 14 min → still queued, advance 2 min → Desk item. Offline: as the existing offline test, for a `spec_card`. |
| 4. Becomes unable → fires after the wait; able again before → stays queued | `paused_at` / `last_seen_at` give the start of the wait; resuming or reconnecting sets `anyCanWork` | BA busy on one task with drafts queued; pause it; advance 16 min; pass → fallback for the queued drafts. Second case: pause, advance 10 min, resume, advance 10 min (heartbeat), pass → still queued; then dispatch. Same with `r.close()` / `w.connectRunner()` for offline. |
| 5. Other BA task types follow the rule or are named | The decision is in `baTaskPass` for every kind; exceptions listed above | Repeat AC 1 with `phase_report` tasks (`completedPhase` helper in `ba-tasks.test.ts`): several phases, one BA, > 15 minutes, no template report. |
| 6. Existing tests pass | Immediate fallback for none hired and failed attempts kept; offline wait from `updated_at` kept | Run `ba-tasks.test.ts`, `spec-card-dropped.test.ts`, `needs-split*.test.ts`, `repo-scoping*.test.ts`, `mail-draft.test.ts`, `intake-batch.test.ts`, `planner-missing-fields.test.ts`, `dispatcher-isolated-passes.test.ts`, `hook-cards-routing.test.ts`, then the server suite. |

## Files to change

- `apps/server/src/dispatcher/ba-tasks.ts` (main change, `noBaSince` helper, doc comment)
- `apps/server/src/dispatcher/ba-agent-sql.ts` (`includePaused` option)
- `apps/server/src/commands/spec-card.ts` (doc comments only)
- `packages/shared/src/phases/index.ts` (doc comment on `BA_TASK_STALL_MS`)
- `docs/design/phases.md` (A12 wording)
- New test file in `apps/server/test/`

No migration, no new event, no runner or prompt change. Estimated size: about 80-120 changed lines of product code
plus about 250 lines of tests.
