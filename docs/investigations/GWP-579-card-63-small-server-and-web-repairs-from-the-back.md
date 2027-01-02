# GWP-579: seven small server and web repairs from the backlog

Base commit: `7bfe9789d` (origin `development`). Repository: GuildwiseHQ (apps/server, apps/web, packages/shared).

## The question

The card bundles seven backlog items (R1 to R7). For each one: what is still broken on `development`, and what is the
smallest change, with its test, that closes it.

## Summary: most of the card has already shipped

The backlog items were filed before their fixes landed. Four of the seven are already on `development` with tests.

| # | Repair | State on the base commit | Work left on this card |
|---|---|---|---|
| R1 | Park and next-batch verdicts in Ada's decision memory | **Shipped** (GWP-492: `aa0b44b89`, `a137944a8`) | One missing test: undoing a **next-batch** verdict (only undoing a park is tested) |
| R2 | No Drop badge on a reopened item; "Keep them open" | Reopen part **shipped** (GWP-479: `df9a7650b`). **"Keep them open" still shows the verdict badge** | Server: hide the verdict of an `owner_kept` row in the API. Test for "Keep them open" |
| R3 | Reason of a failed "Review on GitHub" journey step | **Shipped** (GWP-496 part 3: `e66c4378a`) | None. Existing server and web tests cover every criterion |
| R4 | A held finalize conflict DevOps could not resolve is a real conflict | **Shipped** (GWP-495: `310094020`, tests `a93702b0d`, `0ab9b917f`) | None. Existing test proves the budget is unchanged |
| R5 | Review-round usage never goes down (GWP-236, 4 to 3) | **Explained and locked in** (GWP-316/GWP-495: `54d715f74`, rebuild tests) | None. Cause and tests exist; see R5 below |
| R6 | Reopen runtime-refused DevOps requests when the runtime changes | **Not built** (GWP-562 follow-up) | New: the main work of this card |
| R7 | No rejection storm for `auth_expired` / `runtime_unavailable` | **Not built** (GWP-557 follow-up) | Platform storm detector excludes these codes. Owner decision pending on the per-card Desk item (see R7) |

The builder therefore makes **four commits**: R1 (test only), R2, R6 and R7. R3, R4 and R5 need no commit: an empty
commit or a duplicate test would add nothing. The handoff should name the existing tests that cover them (listed below)
and run them. "One commit per repair" is read as one commit per repair that still needs a change.

---

## R1: park and next-batch decision memory

### Findings

- `apps/server/src/ceo/backlog-triage.ts:337` `appendVerdict` writes the `BacklogItemTriaged` event and, for an acted
  `park` or `next_batch`, `recordDecisionIn` in the same transaction. It uses class `backlog.manage`, the reason
  `Backlog triage: <reason>`, subject `backlog_item`, and source ref `triage:<runKey>:<itemId>` (`decision-memory.ts:99`).
- Corrections can name a decision (`decisionId`). Undo of an action-less triage decision calls `keepTriagedItem`
  (`backlog-triage.ts:699`, from `corrections.ts:205`), which accepts **both** `park` and `next_batch`.
- Tests in `apps/server/test/ceo-operator-backlog.test.ts`, describe "park and next-batch verdicts in Ada's decision
  memory" (line 288):
  - one memory per acted park **and** next batch, shaped like a drop (line 311);
  - no duplicate on a second run (354), shown in the brief and in show decision (360);
  - a correction naming a next-batch decision (371), the 404 and `nothing_to_undo` errors (396);
  - **undo of a park** (428), and no memory for a Hands-on suggestion (453).
- Gap: no test undoes a **next-batch** verdict. The criterion says "Undoing either verdict still works."

### Design

Test only, no product change. In the same describe block, after the park-undo test, add:

```ts
it('undo of a next batch keeps the item open as the owner\'s and records the lesson', async () => {
  const decision = (await memoryOf(id('next')))[0];
  const res = await ok<any>(owner('POST', '/api/ceo/corrections', {
    decisionId: decision.id, text: 'Leave this one with me', remedy: 'undo',
  }));
  expect(res.remedyResult).toMatch(/^Kept open/);
  expect((await verdictOf(id('next'))).state).toBe('owner_kept');
  expect((await row(id('next'))).status).toBe('open');
  // one owner_undo lesson about the decision, with its triage ref
  // a second undo answers "Not undone: the item is already kept open."
});
```

Trap: the earlier test at line 371 already put a correction on `id('next')` (no remedy). That does not block an undo,
but keep the new test after it and do not reuse its expectations. The tests in this describe share state and run in
order.

Commit: `Test the owner's undo of a next-batch triage verdict`.

---

## R2: no Drop badge on a reopened or kept item

### Findings

- Reopen is fixed. The `BacklogItemReopened` projector (`projections/backlog.ts:123`) clears the seven `triage_*`
  columns, so `itemDto` returns `triage: null`. Tests: `apps/server/test/backlog-triage-cutoff.test.ts` describe
  "reopening a dropped item clears its triage verdict" (line 165), including the rebuild (231) and the returned DTO
  (238).
- **Still broken: "Keep them open".** `backlogTriageAnswered` (`backlog-triage.ts:643`) appends, for any answer other
  than `o1`, a `BacklogItemTriaged` event with **the same verdict** and `state: 'owner_kept'` (`ownerEvent`, line 673).
  The projector (`projections/backlog.ts:163`) copies verdict and state onto the item. `itemDto`
  (`commands/backlog.ts:72`) returns `triage` whenever `triage_verdict` is set. `Backlog.tsx:489` shows the badge for
  every open item with a verdict other than `release_now`, and `triageBadge` (`Backlog.tsx:172`) prints the verdict
  word for `owner_kept`. So an item Ada wanted to drop, which the owner chose to keep open, shows **"Drop"**. The same
  happens after the owner's undo of a park or next batch (R1): it shows "Park" or "Next batch". GWP-492 section 3
  recorded this as a known follow-up.
- No test covers the "Keep them open" answer (`o2`).

### Options

| Option | What | Verdict |
|---|---|---|
| A. Projector clears the item's `triage_*` columns on `owner_kept` | No badge | **Rejected.** The sweep counts `triage_verdict IS NULL` as untriaged (`backlog-triage.ts:146`), so every kept item would count toward the next sweep. That changes triage behaviour. |
| **B. `itemDto` returns `triage: null` when `triage_state = 'owner_kept'`** | The API and the page show no verdict. Item columns and verdict history are untouched | **Chosen.** One line. Rebuild-safe, because it reads projected state. No web change, because the page already hides the badge when `triage` is null. |
| C. Web shows "Kept open" for `owner_kept` | Keeps information | The API would still carry `verdict: 'drop'`, which the criterion rules out ("no Drop badge or verdict in the API response") |

### Design

`apps/server/src/commands/backlog.ts` `itemDto`:

```ts
// The owner kept the item open ("Keep them open", or the undo of a park or next batch): Ada's verdict no longer applies
// to it, so it carries none (the verdict history in backlog_triage_verdicts stays).
triage: r.triage_verdict && r.triage_state !== 'owner_kept' ? { ... } : null,
```

A later triage run gives the item a new verdict row with its own state (for example `suggested`), which shows again as
before. That is correct: it is a new verdict.

Callers of `itemDto` and of `BacklogItemDto.triage`: only the backlog API and `apps/web/src/pages/Backlog.tsx`. The
runner and Ada read `backlog_triage_verdicts` or the item columns directly, not the DTO. Check with
`grep -rn "itemDto\|\.triage\b" apps/server/src apps/web/src`.

### Tests

Server, in `ceo-operator-backlog.test.ts` (the first describe, which has an open `backlog_triage` Desk item with a
drop suggestion, see "the owner answers: do what Ada suggests" at line 199), or in `backlog-triage-cutoff.test.ts`
with its own Hands-on or `with_owner` run:

1. **"Keep them open".** Make a run whose drop verdicts go to the owner (a Desk item `subkind='backlog_triage'`).
   Answer it with `POST /api/desk/:id/answer` `{ optionId: 'o2', answer: 'Keep them open' }`. Expect for every listed
   item: `status = 'open'`, `backlog_triage_verdicts.state = 'owner_kept'`, and in `GET` of the backlog list (the API
   the page uses) `triage: null`, so no Drop badge.
2. **Owner undo of a park** (R1 flow): after `keepTriagedItem`, the item's DTO has `triage: null`.
3. **Unchanged:** an item with an acted or suggested verdict keeps its `triage` in the DTO, and a reopened item stays
   `null` (existing tests).

Web: no change in the web app, so no new web test is needed. The existing `apps/web/src/test/backlog.test.tsx` already
checks that `triage: null` shows no `backlog-triage` badge (GWP-479 test 8). Run it.

Commit: `Kept backlog items carry no triage verdict in the API, so the page shows no Drop badge`.

---

## R3: why a "Review on GitHub" step failed (already shipped)

`e66c4378a` (GWP-496 part 3) stores the reason. `advanceIn` (`commands/journey-runtime.ts`) redacts it into
`JourneyStepCompleted.reason`. The projector writes `journey_step_runs.outcome` and `failure_reason` (migration
`3067`). `getInstance` (`commands/journeys.ts`) returns `outcome`, `failed` and `failureReason`.
`InstanceHistory.tsx` shows it. Every failure path of the step goes through `advanceIn` with a reason: "cannot start"
(`pr-review-step.ts:187`) and a failed or skipped review request (`settleJourneyReviewSteps`, `:258`, with
`failedReason`, which keeps GitHub's text and the redacted run error). `tick.ts` only calls `settleJourneyReviewSteps`.

Covering tests (run them; no change):
- server `apps/server/test/journey-review-step-reason.test.ts`: the stored reason and `GET /api/journey-instances/:id`
  (line 62), the HTTP status kept and the token redacted (91), `failedReason` (149);
- web `apps/web/src/test/journey-instance-failure-reason.test.tsx`: the reason and failed badge are shown (32), "No
  reason recorded" (47), plain text (52);
- shared `packages/shared/test/pr-review-failure-text.test.ts`.

---

## R4: held finalize conflict DevOps could not resolve (already shipped)

`dispatcher/bottleneck.ts:156-169` appends `RebaseConflict { stage: 'finalize', realConflict: true }` when DevOps
could not resolve a held conflict (`310094020`). `stop-loss.ts` `rebaseOnlyWindow` treats a build pass whose only
cause is a `RebaseConflict` marked `realConflict` as free, live and after a rebuild.

Covering tests (no change): `apps/server/test/stop-loss-rebuild.test.ts`:
- "at the build-pass cap the builder is still claimed, live and after a rebuild" (line 140);
- "a held finalize conflict DevOps could not resolve is free; review rounds and shifts count as before" (278). It
  asserts `buildPasses` is unchanged after the builder's pass;
- the control "a person's send-back in the window ... counts the pass" (297);
- `apps/server/test/rebase-conflict.test.ts` for `isRealConflict`.

---

## R5: review-round usage never goes down (already explained and fixed)

The cause is in `docs/investigations/GWP-316-...md` and `GWP-495-...md` section 1. **It was never a rebuild.** Before
`54d715f74`, `applyShiftReport` (`commands/shifts.ts`, `ChangesRequested`) raised the stop-loss item with
`reviewRounds + 1` for every rejection, also a pre-review one. `cardUsage` (`commands/stop-loss.ts`) counted only
`review` handoffs with outcome `changes`. So the stop-loss Desk item said 4, and the next read said 3.
`54d715f74` introduced `usageWithRejection` (adds 1 only for the stages in `REVIEW_ROUND_STAGES`) and counts
merge-review rejections. GWP-495 section 1b showed that every input of the budget is rebuilt from event-time values.

Covering tests (no change), `apps/server/test/stop-loss-rebuild.test.ts`:
- "GWP-236: a pre-review rejection at the cap shows the review rounds cardUsage counts, without +1" (205) and "a
  review rejection at the cap shows +1, and cardUsage counts the same" (222);
- "a full projection rebuild gives the same counts as before it, and rebuilding again keeps them" (328), on a fixture
  with `reviewRounds: 3`, `buildPasses: 5` and `extensions: 2`.

No commit is needed. The cause is named here and in GWP-495, and it is already in `54d715f74`'s history. If the reviewer
insists on a commit naming the cause, the only honest one would be a test-only commit. Do not change product code for
R5.

---

## R6: reopen runtime-refused DevOps requests when the runtime changes

### Findings

- GWP-562 closes a request refused for its runtime: `applyShiftRejected` → `runtimeRefusalOf` (prefix match on
  `runtime_role_refused:` / `codex_role_refused:`) → `endDevopsShift` → `devopsShiftEndEvents` (`commands/devops.ts:1735`)
  → `DevOpsRequestCompleted { status: 'failed', refusal: { runtime, what, why } }`. The projector
  (`projections/devops.ts:217`) stores `context.runtimeRefusal`. `runtime` is the **shift's** runtime
  (`shifts.runtime`, which is the effective runtime after a workstation override).
- `failRefusedRequest` (`dispatcher/devops.ts:24`: runner too old, too many repositories) does **not** set
  `runtimeRefusal`, so those requests must stay closed and are easy to exclude.
- A person's Retry is `retryDevOpsRequest` (`commands/devops-cancel.ts:237`) → `DevOpsRequestRetried`. Its projector
  sets `status='queued'`, `attempt`, clears approval and `runtimeRefusal`. `retryBlockedReason`
  (`commands/devops.ts:486`) refuses conflict, hygiene and run-environment requests, and requests whose agent or
  workstation is not active.
- The DevOps engineer's runtime changes in two places, each appending `AgentChanged { changes.runtime }`:
  1. `alignDevopsRuntime` (`commands/devops.ts:213`), the system, after `hello` or a runtimes report
     (`runner-gateway/handlers.ts:1287, 1451`). It appends **without** a transaction today.
  2. The owner's agent edit (`commands/agents.ts` around line 655), when `next.runtime !== a.runtime`, inside `withAppendTx`.
  `hr/hr.ts` changes only model, seniority, permissions and role version, never the runtime.
- What a runtime can do is in `packages/shared/src/models/runtimes.ts`. `devopsWorkProblem(runtime, model, work, env)`
  returns null when the runtime can do `work` ∈ `box | outer | scan | prep`. The runner adds facts the server cannot
  know (`env.harness`, `guardShellMissing`). With `env = {}` the server's answer is optimistic in those two cases only,
  and a wrong guess costs one more refusal, which is then final (see "once").

### Options

| Option | What | Verdict |
|---|---|---|
| A. Reuse `DevOpsRequestRetried` from the system | No new event | `by` (a user id) and `source` are required. Making them optional blurs a person's Retry with an automatic reopen in the history |
| **B. New event `DevOpsRequestReopened`, appended in the same transaction as the runtime change** | Clear history, system actor, a durable "reopened once" marker in `context` | **Chosen** |
| C. A dispatcher pass that scans refused requests against the current runtime | No hook in the change paths | Runs every pass, and needs a marker anyway. The trigger is a change, so do it at the change |

### Design

**Shared** `packages/shared/src/events/devops.ts`, next to `DevOpsRequestRetried`:

```ts
defineEvent(
  'DevOpsRequestReopened',
  // GWP-562 follow-up: a request closed for its DevOps runtime is reopened once, by the system, when the engineer's
  // runtime changes to one that can do the work
  z.object({
    requestId: Id,
    attempt: z.number().int().min(2),
    agentId: Id,
    fromRuntime: z.string().min(1).max(60),   // the runtime that refused (refusal.runtime)
    toRuntime: z.string().min(1).max(60),     // the engineer's runtime now
  }),
),
```

Check whether an event catalogue or registry test lists every event type (for example a projector-coverage test), and
add the new type there.

**Projection** `apps/server/src/projections/devops.ts`, the same update as `DevOpsRequestRetried`, plus a marker that
Retry never clears:

```sql
UPDATE devops_requests
   SET status='queued', attempt=$2, shift_id=NULL, approval=NULL, result_summary=NULL, updated_at=$3,
       cancelled_at=NULL, cancelled_by_kind=NULL, cancelled_by_id=NULL, cancelled_by_name=NULL,
       cancel_source=NULL, cancel_reason=NULL,
       context = (COALESCE(context, '{}'::jsonb) - 'runtimeRefusal')
                 || jsonb_build_object('runtimeReopened', jsonb_build_object('at', $3::text, 'from', $4::text, 'to', $5::text))
 WHERE id=$1
```

Add `'DevOpsRequestReopened'` to the dispatcher's wake list (`dispatcher/dispatcher.ts`, next to `DevOpsRequestRequeued`).
`AgentChanged` already wakes it, but the list should name the event that queues work.

**Server helper**, in `apps/server/src/commands/devops-refusal.ts` (it already holds `refusedWorkOf` and
`runtimeRefusalText`):

```ts
/** The work a refused request asks for, as the runtime rule names it: a read-only scan, else work in the safety box. */
export function refusedWorkKind(req: Row): DevopsWork {
  const kind = ((req.context ?? {}) as { requestKind?: string }).requestKind;
  return kind === 'run_scan' || kind === 'deploy_scan' ? 'scan' : 'box';
}

export function runtimeReopenText(from: string, to: string, what: string, attempt: number): string {
  return `Reopened: the DevOps engineer now runs on ${to} instead of ${from}, which can do ${what}. Attempt ${attempt}.`;
}

/**
 * GWP-562 follow-up: the DevOps engineer `agentId` now runs on `runtime`/`model` (effective, after the workstation's
 * switch). Every request of that engineer that was closed for another runtime, was never reopened this way, may be
 * retried and asks for work the new runtime can do is queued again, with one line on its thread and on its card.
 */
export async function runtimeReopenEvents(tx: Tx, agentId: string, runtime: string, model: string): Promise<AppendInput[]>
```

Query (lock the rows: two changes in a row must not both reopen):

```sql
SELECT r.*, a.status AS agent_status, w.status AS workstation_status,
       (SELECT e.id FROM run_environments e WHERE e.devops_request_id = r.id LIMIT 1) AS env_id
  FROM devops_requests r
  JOIN agents a ON a.id = r.devops_agent_id
  JOIN workstations w ON w.id = r.workstation_id
 WHERE r.devops_agent_id = $1 AND r.status = 'failed'
   AND r.context ? 'runtimeRefusal'
   AND NOT (r.context ? 'runtimeReopened')
   AND r.context->'runtimeRefusal'->>'runtime' IS DISTINCT FROM $2
 ORDER BY r.created_at
 FOR UPDATE OF r
```

For each row:
- skip it when `retryBlockedReason(row)` is not null (the same rules as a person's Retry);
- skip it when it has a card that has ended. Check the `cards.status` values for "done" and "cancelled" in
  `projections/cards.ts`;
- skip it when `devopsWorkProblem(runtime, model, refusedWorkKind(row))` is not null ("the new runtime still cannot
  do the work");
- otherwise `attempt = (row.attempt ?? 1) + 1`, `text = runtimeReopenText(refusal.runtime, runtime, refusedWorkOf(row), attempt)`
  and append:
  - `DevOpsRequestReopened` on `streamId.thread(row.id)`, `SYSTEM_ACTOR`, `orgScope(row.org_id)`;
  - `threadMessage(row.thread_id, row.org_id, { kind: 'system' }, 'system', text, { runtimeReopened: true })`;
  - `cardThreadNote(card, text, { devopsRequestId: row.id })` when `row.card_id` is set (the card loaded in `tx`).
    That is the one line on the card thread.

**Call sites** (both inside the transaction of the `AgentChanged` they follow):

1. `alignDevopsRuntime`: wrap each agent's append in `withAppendTx(ctx.pool, tx => …)`. Append the `AgentChanged`,
   then `runtimeReopenEvents(tx, a.id, effective.runtime, effective.model)`. Compute `effective` with
   `effectiveAgentRow({ runtime: next.id, model, ws_model_override })`. Select `w.model_override AS ws_model_override`
   in its query, and use the model the change sets, or the agent's model.
2. `commands/agents.ts` agent edit: when `a.is_devops && next.runtime && next.runtime !== a.runtime`, add
   `...(await runtimeReopenEvents(tx, agentId, eff.runtime, eff.model))` to the same `ctx.store.append`, after the
   `AgentChanged`. Load `model_override` of `a.workstation_id` for `eff`.

**Why this meets "once" and "nothing more":**
- The marker `context.runtimeReopened` is set by the reopen and never cleared (not by Retry, not by a later refusal).
  A request is reopened by a runtime change at most once in its life. Every later reopen is a person's Retry.
- The same change applied again: the agent edit appends nothing when the runtime is unchanged. `alignDevopsRuntime`
  skips agents whose runtime is available. Even if a path did run again, the marker and the `status='failed'` filter
  find nothing.
- A second change (for example to a runtime that refuses again, then a third): the reopened request carries the marker,
  so nothing more happens.
- Refused for another reason (`failRefusedRequest`, crash, timeout, local deny): no `runtimeRefusal`, never selected.
- A change to a runtime that still cannot do the work: `devopsWorkProblem` is not null, so the request is skipped. It
  **keeps no marker**, so a later change to a capable runtime still reopens it once.
- The refusal was for the runtime the engineer is on now (for example, the workstation switch keeps the effective
  runtime): `refusal.runtime = $2`, so it is not selected.
- Rebuild: the marker is projected from the event, so a replay gives the same rows.

Docs: one paragraph in `docs/ARCHITECTURE.md` section 16.2 (DevOps queue), next to the GWP-562 paragraph: a refused
request is reopened once when the engineer's runtime changes to one that can do the work.

### Tests: extend `apps/server/test/devops-runtime-refused.test.ts`

Use the existing harness (`reject(shiftId, { detail: 'runtime_role_refused: …' })`, `runtimeOf`). Remember the GWP-562
trap: **clear `dispatcher.cooldown` and advance the clock 31 s** before asserting an offer or no offer.

1. Refuse request A (with a card) and request B (a read-only scan, `context.requestKind = 'run_scan'`) on runtime X.
   Close request C with `failRefusedRequest` (or a crash end) so it is failed with no `runtimeRefusal`.
2. Change the engineer, through the owner's agent edit (`PATCH` the agent API as the owner), to a runtime that cannot
   scan but can do box work. Pick it from `RUNTIME_GUARANTEES`: one without `devopsScanInBox`, for example the Gemini
   CLI. Expect: A is `queued`, `attempt` 2, `context.runtimeReopened.from = X`, `runtimeRefusal` gone, exactly one
   `DevOpsRequestReopened`, one request-thread line and one card-thread line. B stays `failed` with no marker. C stays
   `failed`.
3. The next dispatcher pass offers A (one new `shift.start` for A's id).
4. Change the runtime to one that can scan (for example opencode or claude-code): B is reopened once. A is not touched
   again (still one `DevOpsRequestReopened` for A).
5. Apply the same change again, and call `alignDevopsRuntime` with the current runtime available: no new events.
6. Refuse A again on the new runtime, then change the runtime once more: A stays `failed` (the marker). Retry by a
   person still works (an existing test).
7. `alignDevopsRuntime` path: the engineer on a runtime the workstation reports unavailable, with a refused request:
   a `hello` with another runtime available reopens it once (system actor).

Unit: `refusedWorkKind` and `runtimeReopenText`. Shared: `DevOpsRequestReopened` parses.

Commit: `Reopen DevOps requests refused for their runtime once when the engineer's runtime changes to one that can do the work`.

---

## R7: no rejection storm for `auth_expired` and `runtime_unavailable`

### Findings

There are two "storm" paths.

1. **The platform storm detector** `scanRejectionStorms` (`apps/server/src/platform-team/detectors.ts:214`) files a
   critical platform bug card ("Rejection storm: …") and a `platform_bug` Desk item when one workstation refuses
   `REJECTION_STORM.count` (8) shifts with the same reason in 30 minutes. It has the clause
   `rejection_reason NOT IN ('busy', 'auth_expired', 'runtime_unavailable')`, which **never matches**, because
   `rejection_reason` is `"<code>: <detail>"` (GWP-557 finding 1). GWP-557 fixed busy with the structured column
   `shifts.rejection_code` (`ShiftEnded.rejectionCode = msg.reason`, `commands/shifts.ts:2009`) and
   `AND s.rejection_code IS DISTINCT FROM 'busy'`. Its follow-up section names exactly this card's item: apply the
   exclusion to `auth_expired` and `runtime_unavailable` by code. **This is the storm the backlog item is about.**
   Today an expired sign-in or a missing runtime on a busy workstation files a critical platform bug.
2. **The per-card Desk item** `raiseRejectionStormItem` (`commands/shifts.ts:2041`, subkind `worktree_rejections`,
   after `REJECTION_DESK_AT = 3` identical rejections of one card):
   - `auth_expired` **never** reaches it: the `rejection` object is set only for `repo_missing`, `worktree_failed`,
     `runtime_unavailable`, `internal` and a file-less `rebase_conflict` (`shifts.ts:1956`). The owner is told by the
     workstation notice `claude_auth_expired` (`commands/workstation-notices.ts` `syncClaudeAuthNotice`, raised from the
     runtimes report, mailed), by `markAccountOut`, and by the card message "The Claude login … has expired".
   - `runtime_unavailable` (except `account_missing:`) **does** reach it, with the back-off. The item ("GWP-x keeps
     being turned away: runtime unavailable … Fix the cause on the workstation (… the runtime)") is **the only Desk-level
     notice** that a runtime is missing. No workstation notice exists for a missing runtime (searched: only Ada's
     `ceo/state.ts:125` text and the card-thread message).

### Decision on the codes

- Codes exempt from the platform storm: **`busy`, `auth_expired`, `runtime_unavailable`**, all values of
  `ShiftRejectReasonSchema` (`packages/shared/src/protocol/runner.ts:1973`). `usage_limited` is not on the card. It is
  already handled as a notice (`claude_usage_limit`) and could join the list later, but that is not decided here.
- Put the list in one named shared constant next to `REJECTION_STORM` (`packages/shared/src/platform/index.ts:62`):

  ```ts
  /**
   * Shift rejections that are a state of the workstation the owner is told about elsewhere, never a defect: a full
   * computer (GWP-557), an expired sign-in or a missing runtime (GWP-579). Matched on the structured code
   * (`shifts.rejection_code`), never on the text.
   */
  export const STORM_EXEMPT_REJECTION_CODES = [
    ShiftRejectReasonSchema.enum.busy,
    ShiftRejectReasonSchema.enum.auth_expired,
    ShiftRejectReasonSchema.enum.runtime_unavailable,
  ] as const;
  ```

  (Import `ShiftRejectReasonSchema` from the protocol module. If that creates an import cycle in shared, use the
  string literals typed `readonly ShiftRejectReason[]`.)

### Design

`platform-team/detectors.ts` `scanRejectionStorms`: replace both clauses (the dead text `NOT IN` and the busy-only code
clause) with one condition on the code:

```sql
WHERE s.outcome = 'rejected' AND s.ended_at > $1 AND s.rejection_reason IS NOT NULL
  AND (s.rejection_code IS NULL OR s.rejection_code <> ALL($3::text[]))
GROUP BY s.workstation_id, s.rejection_reason HAVING count(*) >= $2
```

with `$3 = [...STORM_EXEMPT_REJECTION_CODES]`. Removing the text clause changes nothing, because it never matched.
Rows written before GWP-557 have a NULL code and still count, but they are older than the 30-minute window. Grouping,
signature, title and `reportBug` stay as they are, so storms for other reasons behave exactly as today.

The owner's notices are untouched. This change touches only the detector query: `syncClaudeAuthNotice`,
`markAccountOut`, the card messages in `applyShiftRejected` and the per-card item all stay.

**The per-card Desk item for `runtime_unavailable`: owner decision pending.** The requirement text names
`raiseRejectionStormItem` and says "only the storm item is suppressed". It also says the owner "must still be told,
with the existing notice or desk item, that … a runtime is missing". For `runtime_unavailable` the per-card item *is*
that Desk item. Suppressing it leaves only the card-thread message. I asked the owner (non-blocking, on the card
thread). The options:

- **(a) Recommended:** the per-card item stays for `runtime_unavailable`. It is the owner's runtime-missing notice,
  raised once per card and reason, and coalesced. The "storm" this card removes is the platform storm above.
  `auth_expired` already raises no per-card item. Lock that in with a test.
- (b) Also skip `raiseRejectionStormItem` when `STORM_EXEMPT_REJECTION_CODES` includes `msg.reason` (the back-off
  stays). The owner then learns about a missing runtime from the card thread only.
- (c) (b), plus a new workstation notice "runtime X is missing on Y" from the runtimes report, like
  `syncClaudeAuthNotice`. More scope. It fits a follow-up card better.

The builder builds (a) unless the answer on the thread says otherwise. With (b) it is one condition around the
`raiseRejectionStormItem` call (`shifts.ts:1970`):
`if (same && streak >= REJECTION_DESK_AT && !(STORM_EXEMPT_REJECTION_CODES as readonly string[]).includes(msg.reason))`.

### Tests

Server, `apps/server/test/platform-team.test.ts`, in the describe "busy refusals" (rename it to "refusals that are a
workstation state", or add a sibling describe), using its `refusals(n, reason, code)` helper:

1. A burst of 10 `auth_expired: OAuth session expired` (code `auth_expired`): `platformScan` twice → no bug card, no
   `platform_bug` Desk item.
2. The same for 10 `runtime_unavailable: runtime codex is not available` (code `runtime_unavailable`).
3. A mixed burst, 10 exempt plus 7 `internal` → nothing; one more `internal` → one storm titled with the `internal`
   reason. This mirrors the busy mixed test.
4. The existing "files a rejection storm once per hour" (NULL code) and "a burst with another structured reason still
   files a bug card" must pass unchanged.

Server, the owner is still told (in `dispatch-rejections.test.ts`, which already drives `shift.rejected` through the
fake runner):

5. Three or more `auth_expired` rejections of one card: no `worktree_rejections` Desk item, and the card thread has
   the "login … has expired" message. Separately, a runtimes report with `auth: 'expired'` raises the
   `claude_auth_expired` notice. An existing workstation-notice test covers this; name it in the handoff.
6. Three `runtime_unavailable` rejections of one card: under (a), the `worktree_rejections` item is raised once, as
   today (this proves the owner is told). Under (b), no item, the back-off is still set, and the card message is still
   posted.

Commit message: name the decision, for example: `Rejection storms skip shifts refused for an expired sign-in or a missing runtime, matched on the structured code (busy, auth_expired, runtime_unavailable)`.

---

## Files to change

| File | Repair | Change |
|---|---|---|
| `apps/server/test/ceo-operator-backlog.test.ts` | R1 | next-batch undo test |
| `apps/server/src/commands/backlog.ts` | R2 | `itemDto`: no triage for `owner_kept` |
| `apps/server/test/ceo-operator-backlog.test.ts` (or `backlog-triage-cutoff.test.ts`) | R2 | "Keep them open" test, owner-undo DTO check |
| `packages/shared/src/events/devops.ts` | R6 | `DevOpsRequestReopened` |
| `apps/server/src/projections/devops.ts` | R6 | its projector |
| `apps/server/src/dispatcher/dispatcher.ts` | R6 | wake list |
| `apps/server/src/commands/devops-refusal.ts` | R6 | `refusedWorkKind`, `runtimeReopenText`, `runtimeReopenEvents` |
| `apps/server/src/commands/devops.ts` | R6 | `alignDevopsRuntime` in a transaction, calls the helper |
| `apps/server/src/commands/agents.ts` | R6 | the agent edit calls the helper for a DevOps runtime change |
| `apps/server/test/devops-runtime-refused.test.ts` | R6 | tests 1-7 |
| `docs/ARCHITECTURE.md` section 16.2 | R6 | one paragraph |
| `packages/shared/src/platform/index.ts` | R7 | `STORM_EXEMPT_REJECTION_CODES` |
| `apps/server/src/platform-team/detectors.ts` | R7 | the code condition |
| `apps/server/test/platform-team.test.ts`, `apps/server/test/dispatch-rejections.test.ts` | R7 | tests 1-6 |

Roughly 250 to 350 changed lines including tests, most of it R6.

## Acceptance criteria → design → tests

| Criterion | Design | Test |
|---|---|---|
| R1: park and next batch create memories shaped like drop; undo works for both | Shipped (GWP-492) | Existing tests at 311, 354, 360, 371, 428, plus the **new next-batch undo test** |
| R2: reopened item has no Drop badge or verdict; "Keep them open" leaves items open with no Drop badge | Reopen shipped (GWP-479). `itemDto` hides `owner_kept` | `backlog-triage-cutoff.test.ts` 165-259, plus the **new "Keep them open" test**. Web: existing `backlog.test.tsx` (no web change) |
| R3: API returns the reason; page shows it; server and web test | Shipped (GWP-496) | `journey-review-step-reason.test.ts`, `journey-instance-failure-reason.test.tsx` |
| R4: `realConflict: true`, budget unchanged | Shipped (GWP-495) | `stop-loss-rebuild.test.ts` 140, 278, 297 |
| R5: cause named; count the same after a rebuild; never lower | Shipped; cause in GWP-316 and GWP-495 and above | `stop-loss-rebuild.test.ts` 205, 222, 328 |
| R6: reopened once with one line; others stay closed; second or repeated change reopens nothing | `DevOpsRequestReopened`, marker, filters | `devops-runtime-refused.test.ts` new tests 1-7 |
| R7: no storm for both codes by structured code; owner still told; other storms unchanged | `STORM_EXEMPT_REJECTION_CODES` in the detector; per-card item per the owner's answer | `platform-team.test.ts` 1-4, `dispatch-rejections.test.ts` 5-6 |
| Each repair its own commit with its test; suites and typecheck pass | Four commits (R1, R2, R6, R7). R3, R4 and R5 need none | Full apps/server and apps/web suites and typecheck before handoff |

## Risks and traps

- **R6, the cooldown hides bugs.** Every "is it offered" assertion clears `dispatcher.cooldown` and advances the clock
  31 s (GWP-562 trap).
- **R6, no reopen loop.** The marker must never be cleared, not by Retry, not by `DevOpsRequestCompleted`. Check the
  `Completed` projector's `context ||` merge: it adds keys and does not replace `context`.
- **R6, transaction.** `alignDevopsRuntime` appends without a transaction today. Put the `AgentChanged` and the
  reopen events in one `withAppendTx`, so a crash between them cannot leave a runtime changed with nothing reopened.
- **R6, effective runtime.** Compare with the runtime the next shift will really use (`effectiveAgentRow` with the
  workstation's `model_override`), because `refusal.runtime` is the shift's effective runtime.
- **R6, overlap.** GWP-565, GWP-566 and GWP-576 change DevOps runtimes in `apps/runner` adapters and possibly
  `RUNTIME_GUARANTEES`. This card reads `devopsWorkProblem` and does not change it. If one of them lands first, the
  test's choice of "a runtime that cannot scan" may change. Pick it from `RUNTIME_GUARANTEES` in the test, not by name,
  if that is easy.
- **R2:** do not clear the item's `triage_*` columns. The sweep counts `triage_verdict IS NULL`.
- **R7:** do not match text. Do not change grouping or titles. Do not touch `syncClaudeAuthNotice`, `markAccountOut`
  or the card messages.
- **R3, R4 and R5:** do not add product changes or empty commits. Name the covering tests in the handoff.

## Backlog items

Release the seven items named on the card when it is finalized. Four of them (R1, R3, R4, R5) were already fixed by
earlier cards; this card closes the gaps and confirms the rest.
