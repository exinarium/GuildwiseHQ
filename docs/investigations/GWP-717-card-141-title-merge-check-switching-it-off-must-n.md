# Merge check switch-off must not roll back when one card may not land yet

## Question

When the project owner switches the merge check off, `setMergeCheck` (`apps/server/src/commands/projects.ts`) calls
`releaseMergeCheckQueue` (`apps/server/src/commands/merge-check-queue.ts`) inside the same transaction. It lands every
card that waits in the queue or is in a test through `queueExecute` -> `finalizePayload`. `finalizePayload` throws
`conflict()` when the order rule refuses a card, and that throw aborts the whole transaction: the setting stays on, and
cards that could land do not. How should the release handle each card by itself, how does a refused card continue on its
own once its predecessor has landed, and what happens to a late result of the cancelled job?

## Findings

1. **The rollback.** `releaseMergeCheckQueue` collects the events of a lane in one array and calls `queueExecute` inline
   for every open entry whose card is `finalize_state='checking'`. `finalizePayload` starts with
   `orderGateRefusal(tx, card)` and throws on a refusal; it also throws `no_worktree`. Either throw leaves the function,
   `withAppendTx` rolls back, and the route answers 409. The setting, the cancel of the running job and the landings of
   the other cards are all undone.

2. **The existing pattern for "one card of a set may not land".** `dispatchLanding` (same file) already solves this for a
   green batch: one savepoint per entry, an explicit `orderGateRefusal` check before `landingCard`, and on a refusal
   `sendBackEvents` writes `MergeCheckEntryWithdrawn` plus `orderHeldEvents(...)` from `finalize.ts`. `orderHeldEvents`
   appends `FinalizeFailed` (the projection in `projections/testing.ts` sets the card `status='queued'`,
   `finalize_state='failed'`, `finalize_error=<message>`) and the thread note
   `Not merged: <B> waits for <P> to land before it merges. <extra>`. The message comes from `orderGateRefusal`, so it
   names the predecessor. `heldEntries` does the same for queued entries. `merge-check-queue.test.ts` covers both
   ("a card of a green batch that cannot land").

3. **How a held card continues today (the planner left this open).** A card at `stage='finalize', status='queued'` is
   claimed by the Finalize stage's role, which is `ba` in every built-in code workflow (`packages/shared/src/workflows/
   builtin/code*.ts`, `claimRole: 'ba'`). The dispatcher (`dispatcher/candidates.ts`, the `card_dependencies ... NOT
   landedSql(dc)` clause with `holdsAtStageSql`) does not offer it while a dependency has not landed; every kind holds at
   Finalize. Once the predecessor has landed, the BA is offered the card and its normal `aom finalize` runs
   `finalizeTail`. With the merge check off, `mergeCheckRoute` returns `direct`, so the card lands through
   `finalize.execute` with no merge-check run. When the predecessor landed with code after the card was verified (built
   ahead), `orderGatePass` (`dispatcher/order-gate.ts`) sends the card back to Build for the re-check instead. That is the
   order rule, and it stays as it is. Nothing in this path depends on the merge-check queue, the lanes or
   `sweepMergeCheck`. It is the "existing dependency/order mechanism" the card's constraints ask for, and the same one
   `dispatchLanding`'s held cards rely on today.

4. **Late results are already ignored.** `applyMergeCheckResult` first calls `completeCommand(ctx.pool, commandId, ...)`,
   then locks the lane and returns when `batch.status !== 'running'`. `cancelledJob` writes `MergeCheckBatchFinished`
   with `status:'cancelled'`, so the batch is no longer running and a late pass or fail result changes nothing.
   `sweepMergeCheck` only picks batches with `status='running' AND deadline_at < now`, so it never touches a cancelled
   batch. Its `advanceLanes` finds no open entry for the released lane. Requirement 6 is therefore met by the current
   code and only needs tests that pin it.

5. **Running job.** The cancel of a running cards job (`cancelledJob` plus the `mergecheck.cancel` runner command) is
   correct today. The card in that job (entry `testing`) goes through the same loop as a queued one, so it lands once,
   or waits as in finding 2 if the order rule refuses it.

6. **Entries without a card** (the existing "switching it off" test) hit `if (!card || card.finalize_state !==
   'checking') continue;` after the withdrawal. That stays.

## Options

| | A. Per-card savepoint; a refused card goes back to Finalize with `orderHeldEvents` (recommended) | B. Catch the conflict thrown by `finalizePayload` | C. A new server-side resume that lands held cards without the BA |
|---|---|---|---|
| Switch-off never rolls back | yes | yes, if every throw is caught inside a savepoint | yes |
| Order rule untouched | yes, explicit `orderGateRefusal` before landing | yes | needs its own copy of the gate checks |
| `finalizePayload` unchanged for other callers | yes | yes | yes |
| Resume with the merge check off | existing dispatcher hold plus BA finalize (finding 3) | same as A | new pass in `orderGatePass` or a landing hook; it needs a marker for "authorised, only waits for order" and bypasses the BA's checks (requirement checklist, verdict binding, owner-approval lapse) |
| Consistent with the code | same as `dispatchLanding` / `heldEntries` | matches on error text or codes, brittle | new mechanism; the constraints argue against it |
| Migration | none | none | probably a marker column, or reuse of withdrawn entries |

**Recommendation: A.** It reuses the gate, the note style and the resume path that the green-batch case already uses and
tests. It needs no migration and no change to `finalizePayload`, `orderGate` or `orderGatePass`.

A real limit of A: "continues by itself" means the dispatcher offers the card to the project's BA once the predecessor
has landed. A project with no BA hired finalizes every card by hand, so the owner presses Finalize for B as for any card.
That is today's behaviour for every Finalize card, and out of scope here.

## Design

### `releaseMergeCheckQueue` (`apps/server/src/commands/merge-check-queue.ts`)

Keep the outer shape: lanes, `lockLane`, cancel of a running cards job, open entries in `position` order. Change the
per-entry part:

```ts
// lane-level first, so a card failing below never undoes the cancel
if (running && running.kind !== 'base') {
  await ctx.store.append([cancelledJob(lane, running, MERGE_CHECK_SWITCHED_OFF, at)], { tx });
  await enqueueRunnerCommand(tx, running.workstation_id, 'mergecheck.cancel', { jobId: running.id }, ...);
  sent.push(running.workstation_id);
}
for (const [i, e] of open.entries()) {
  const withdrawn = (reason: string) =>
    event(lane, 'MergeCheckEntryWithdrawn', { entryId: e.id, projectId: lane.projectId, reason: reason.slice(0, 500), at });
  const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [e.card_id]);
  if (!card || card.finalize_state !== 'checking') {          // unchanged: no card, or it left the check
    await ctx.store.append([withdrawn(MERGE_CHECK_SWITCHED_OFF)], { tx });
    continue;
  }
  const action = e.action as CompletionAction;
  const scope = projectScope(card.org_id, card.project_id);
  // the one order gate of every landing path: a refused card waits in Finalize with the reason, the others go on
  const held = await orderGateRefusal(tx, card);
  if (held) {
    await ctx.store.append([
      withdrawn(`${MERGE_CHECK_SWITCHED_OFF}; a dependency is not ready: ${held.message}`),
      ...orderHeldEvents(card, action, held.message, null, SYSTEM_ACTOR, scope, switchedOffHeldText(card.ref)),
    ], { tx });
    continue;
  }
  const sp = `merge_check_release_${i}`;
  await exec(tx, `SAVEPOINT ${sp}`);
  try {
    const ws = await queueExecute(tx, card, action, { expectedSha: e.card_sha });
    await ctx.store.append([withdrawn(MERGE_CHECK_SWITCHED_OFF), finalizeRequested..., switchedOffNote...], { tx });
    await exec(tx, `RELEASE SAVEPOINT ${sp}`);
    sent.push(ws);
  } catch (err) {
    await exec(tx, `ROLLBACK TO SAVEPOINT ${sp}`);
    ctx.log.error({ err, cardRef: e.card_ref, projectId }, 'merge-check entry not landed at switch-off');
    await ctx.store.append([withdrawn(`${MERGE_CHECK_SWITCHED_OFF}; it could not be landed: ${errorText(err)}`),
      FinalizeFailed + note (same shape as the 'error' branch of sendBackEvents)], { tx });
  }
}
```

Points that matter:

- **Order check before the savepoint, not by catching the throw.** It uses the same call as `dispatchLanding` and
  `heldEntries`, so a refusal is a normal branch, not an error. The savepoint is for anything else (`no_worktree`, an
  SQL error on one card's events). Push to `sent` only after `RELEASE`, so a rolled-back card's workstation is not told
  about a command that no longer exists.
- **Append per card inside the savepoint**, not one array at the end of the lane. Otherwise one card's failing append
  would undo the others. `dispatchLanding` already appends inside savepoints; `afterCommit` hooks only run on commit,
  so this is safe.
- **Note text.** The order note comes from `orderHeldEvents`, so it reads
  `Not merged: <B> waits for <P> to land before it merges. <extra>`. Suggested `extra`
  (`switchedOffHeldText(ref)`): `The project owner switched the merge check off; <B> left its queue and waits in
  Finalize, and lands once its order allows.` Keep the existing landing note for the cards that land
  (`The merge check was switched off by the project owner; landing without it. ...`). The error branch: `Not merged: the
  merge check was switched off, but <B> could not be landed (<why>). Nothing was merged; it waits in Finalize.`
- **No change** to `finalizePayload`, `queueExecute`, `orderGateRefusal`, `orderGate`, `orderGatePass`,
  `dispatchLanding`, `landingCard`, `applyMergeCheckLandResult`, `finalizeTail` or `resolveLargeMergeIn`.
- **`setMergeCheck`** (`projects.ts`) needs no change: `releaseMergeCheckQueue` no longer throws for a card, the
  `ProjectMergeCheckSet` event commits with whatever each card did, and the existing `deliverPending` loop tells the
  workstations.
- **Late results** (`applyMergeCheckResult`, `sweepMergeCheck`): no code change; tests pin finding 4. If the builder
  sees a reason to harden it, the only acceptable change is a comment. The guard `batch.status !== 'running'` is the
  idempotency key.
- The doc comment of `releaseMergeCheckQueue` should say: each card is handled by itself; a card the order rule refuses
  waits in Finalize with the reason and is offered again once its order allows; a card that cannot be prepared goes back
  to Finalize with the reason; the switch-off itself always takes effect.

### Data model and API

No migration, no new event type, no API change. Events used: `MergeCheckBatchFinished` (cancelled),
`MergeCheckEntryWithdrawn`, `FinalizeRequested`, `FinalizeFailed`, thread messages. No change in `apps/web`,
`apps/runner` or `packages/shared`.

## Tests

The card's test plan names `merge-check-setting.test.ts`, but the real-card machinery (armed lane, owner finalize
through the pipeline, `pendingRun`, `result()`, `eventsOf`, `landedDependency`, the merge-check-capable fake runner) lives
in `apps/server/test/merge-check-queue.test.ts`. Put the new `describe('switching the merge check off with real
cards')` there, or in a new `merge-check-switch-off.test.ts` that copies only the helpers it needs. Do not reach into
another test file's helpers by import. Keep the existing "switching it off" test in `merge-check-setting.test.ts`
unchanged and green.

Setup (one project, merge check on, lane armed with `armLane()`, `hireTeam(w)`):

1. **C first:** `finalize('Switch C')`, then `advanceLanes`. A `mergecheck.run` job `[C]` is running (`pendingRun()`,
   entry `testing`).
2. **A and B:** `finalize('Switch A')` and `finalize('Switch B')`. Both are queued (`queued`) behind the running job.
3. **P:** `w.card({ title: 'Switch P' })` stays in To do (not landed). Then
   `INSERT INTO card_dependencies (card_id, depends_on_card_id) VALUES (B, P)`. Every kind holds at Finalize.
4. Switch off as the owner through the route the UI uses: `PUT /api/projects/:id/merge-check {enabled:false}`.

Assertions, mapped to the acceptance criteria:

| AC | Assertion |
|---|---|
| 1 | The PUT answers 200; `GET /api/projects/:id` reads `mergeCheck: false`; one new `ProjectMergeCheckSet`. |
| 2 | A: one `FinalizeRequested`, one `finalize.execute` with `cardId=A`; entry `withdrawn`. |
| 3 | B: no `FinalizeRequested`, no `finalize.execute`; card `stage='finalize', status='queued', finalize_state='failed'`, `finalize_error` matches `waits for <P.ref>`; thread note matches `Not merged: <B.ref> waits for <P.ref> to land before it merges`; entry `withdrawn` with a note naming P. |
| 4 | `w.hire('Ben','ba','senior')` after the switch-off. While P is open, the BA is not offered B (check the dispatcher the way `dispatcher-order.test.ts` checks a held card). Land P with `UPDATE cards SET status='done', stage='done'` (the `landedDependency` pattern; `landed_at` stays NULL, so no re-check is due). Then `p.next('Ben')` gets B at Finalize; the BA reports `finalized`; one `finalize.execute` for B; no new `mergecheck.run`, no new `merge_check_entries` row for B; `finalize_error` is NULL (the note no longer applies). Answer the command `ok` and B reaches `done`. |
| 5 | A `mergecheck.cancel` command with `jobId` = C's batch (`r.waitFor('command', f => f.command==='mergecheck.cancel')`); batch `status='cancelled'`; C: exactly one `FinalizeRequested` and one `finalize.execute`. |
| 6 | Snapshot C's card row, C's thread messages, all `merge_check_entries`, C's `FinalizeRequested` / `MergeCheckFailed` events, and bug cards (`parent_card_id=C`). Deliver `applyMergeCheckResult(ctx, ws, cmd.id, cmd.payload, true, result(jobId, [C], []))` (pass), then the same with a failing suite, then with `ok=false`. Then set the batch's `deadline_at` in the past and run `sweepMergeCheck`. Everything equals the snapshot; the `mergecheck.run` runner command is no longer `pending`/`sent`; still exactly one `finalize.execute` for C. |
| 7 | Covered by 1 to 3 (B's refusal does not roll back A, C or the setting). Add one small test where the only queued card has `branch_name=NULL` (`no_worktree`): the switch-off still succeeds, the card is in Finalize with the reason, no `finalize.execute`. |
| 8 | Existing `merge-check-setting.test.ts` "switching it off" unchanged; run the whole `apps/server` suite and `pnpm typecheck`. |

Optional, recommended: the order rule is not bypassed when P lands with code after B was verified. Set P's
`landed_at=now()` and `status='done'`, run `orderGatePass(ctx)`: B goes back to Build (`DependencyRecheckDue`) and no
`finalize.execute` is queued for it.

Regression tests to run: `merge-check-queue.test.ts` (the held-card tests share `orderHeldEvents`),
`merge-check-setting.test.ts`, `finalize.test.ts`, `ba-finalize.test.ts`, `project-delete-merge-check.test.ts`.

## Risks

- **Same file as GWP-664** (same group, in build): it edits `applyMergeCheckResult` and `advanceLane`. This card only
  edits `releaseMergeCheckQueue`, so expect at most a textual merge. No code dependency either way.
- **Savepoint misuse:** an error after an append but before `RELEASE` must roll back to the savepoint before anything
  else runs in the transaction (Postgres aborts the transaction otherwise). Follow `dispatchLanding` exactly.
- **Board wording:** a held card shows `finalize_state='failed'` with the order message, the same as a green-batch held
  card today. That is accepted and consistent.
- **No BA hired:** see the limit under Options. Nothing regresses: before this change such a card could not be released
  at all.
