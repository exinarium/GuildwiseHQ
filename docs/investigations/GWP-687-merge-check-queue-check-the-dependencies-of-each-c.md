# GWP-687 Merge check queue: dependency gate per entry before landing, error isolation, project delete

Base: `development` at 2bf3e0165. Server only (`apps/server`). Follow-up to GWP-592.

## 1. The question

1. A dependency of a card is opened again while the card waits in the merge check. When the green batch result is
   applied, `dispatchLanding` throws inside the transaction that writes the batch result, so the whole result rolls
   back and the batch waits for its deadline. How should a per-entry gate failure be handled, and which go-back event
   should the card get?
2. How do we keep an unexpected error in one entry's landing from stalling the whole batch, and still write the result
   once (idempotent)?
3. How does `deleteProjectRows` remove the project's `merge_check_*` rows?

## 2. Findings

### 2.1 Where the throw comes from

- `onBatchResult` (`apps/server/src/commands/merge-check-queue.ts:696`), case `land` (line 811): appends
  `MergeCheckBatchFinished`, then calls `dispatchLanding` (line 1219) in the same transaction.
- `dispatchLanding` calls `finalizePayload(tx, card, …)` for each entry (line 1236).
- `finalizePayload` (`apps/server/src/commands/finalize.ts:296`) starts with
  `const held = await orderGateRefusal(tx, card); if (held) throw conflict(held.code, held.message);`.
  `orderGateRefusal` (finalize.ts:248) wraps `orderGate` from `apps/server/src/dispatcher/dependencies.ts:210`. This is
  the single order/dependency gate that every landing path uses (`requestFinalize`, `resolveLargeMergeIn`, the gap
  decision, BA finalize). It returns codes `dependency_decision_open | stacked_unlanded | waits_for_dependency |
  dependency_recheck_due`, with a plain message that names the blocking refs.
- `finalizePayload` can also throw `no_worktree`, and a missing card row gives a `TypeError` (`card.org_id` of
  `undefined`). Any SQL error inside (identity fields, excluded commits, the event append and its projectors) aborts the
  whole Postgres transaction.
- The throw escapes `withAppendTx` in `applyMergeCheckResult` (line 661). The transaction rolls back and the batch stays
  `running`. `completeCommand` already ran outside the transaction, so nothing sends the result again. Only
  `sweepMergeCheck` acts, at the deadline (delivery + queue + job limit, about 3h10m). It applies a synthetic `not_run`
  result, every entry is requeued with `attempts + 1`, they are tested again, come back green, and hit the same throw.
  After `MERGE_CHECK_NOT_RUN_MAX` (3) rounds the lane pauses. So one card holds the whole lane for hours, then pauses
  it.

### 2.2 Constraint we must not break: one chain, exactly the tested tree

GWP-592 lands a green batch as one chain. `mergecheck.land` gets `{ baseSha, tree, cards[] }`
(`packages/shared/src/runs/merge-check-commands.ts:59`), and the runner pushes only when the composed tree equals the
tested tree. Otherwise it answers `treeMismatch` and the server requeues. The batch A+B+C was tested as one tree.
**A+C was never tested**, so landing A and C from that result would land an untested combination (and the runner would
refuse it anyway with `treeMismatch`). The same rule already drives the existing paths:

- `cancelLeftJob` (line 254): a card of a running job left, so it is withdrawn and the others are requeued
  (`batch_discarded`, "another card of the batch left the merge check") and tested again without it.
- `failedEvents` (line 1096): one card is red, so it goes back to Build and the others are requeued `batch_discarded`.
- Test (d) in `apps/server/test/merge-check-queue.test.ts:786`: "one red card in a batch of four: the other three land"
  means they land after a re-test without the red card.

So "A and C land" means: A and C keep their places, are tested together without B, and land from that green result.
This is what the requirement says: "land as they would without the failing entry". The ABC batch itself is finished
(`done`) and never tried again.

### 2.3 Which go-back event (the open choice from planning)

| Option | What it does to the card | Fit |
|---|---|---|
| `MergeCheckFailed` (merge-check rework path) | Back to **Build**, `rework_round + 1`, wipes `build_evidence` and approvals | Wrong. The card's code is fine; it only has to wait. A rework round would also count towards the 4-round split order. |
| `MergeCheckEntryRequeued` | Stays in the queue | Wrong. It would be tested and dropped again on every round (a loop). |
| **`MergeCheckEntryWithdrawn` + `FinalizeFailed` + card message** | Leaves the queue. The card stays in **Finalize**, `status='queued'`, `finalize_state='failed'`, `finalize_error` = the gate message | **Chosen.** It is exactly the "order held" landing refusal the other landing paths already write (`orderHeldEvents`, finalize.ts:868), and the merge check already uses the same pair for an untestable head (`untestableEvents`, line 408) and a conflict (line 884). |

After `FinalizeFailed` the existing order machinery takes over with no new rules:

- `waits_for_dependency`: the waiting rule in `dispatcher/candidates.ts` keeps the card at Finalize until the
  dependency lands. Then the BA finalizes it again and it re-enters the queue.
- `dependency_recheck_due`: `orderGatePass` (`dispatcher/order-gate.ts:25`) moves it to Build with
  `DependencyRecheckDue` and the re-check note.
- `dependency_decision_open` / `stacked_unlanded`: held by their own flows, as on every other landing path.

The rules stay identical to the claim/order gate because we call the same `orderGateRefusal` → `orderGate` →
`dependencyStates`. No copy of the predicates is made, and `candidates.ts` / `dependencies.ts` are not changed.

### 2.4 Error isolation inside one transaction

A JS `try/catch` alone is not enough: a SQL error inside the transaction puts Postgres into "current transaction is
aborted". The codebase already isolates per item with savepoints (`ceo/review.ts:629`, `spec-card.ts:539`,
`simulation/wipe.ts:88`). The event store append (`eventstore/pg-event-store.ts:56`) is pure SQL (inserts, projectors,
reactors, `pg_notify`), so rolling back to a savepoint fully undoes an append. `pg_notify` from a rolled-back
subtransaction is discarded.

Idempotency already holds once the transaction commits. `applyMergeCheckResult` locks the lane, reads the batch
`FOR UPDATE`, and returns when `status <> 'running'`. The bug is only that the transaction never committed. With the
fix it always commits, so a second delivery of the same result, and the sweep, find the batch `done` and do nothing.

### 2.5 Project delete

Migration `apps/server/migrations/3071_merge_check_queue.sql` is the only migration that creates `merge_check_*` tables
on development: `merge_check_entries`, `merge_check_batches`, `merge_check_base_results`, `merge_check_lanes`. All four
have `project_id uuid NOT NULL` and **no foreign keys** ("a rebuild truncates cards"). So no migration is needed, any
order works, and the catalog guard in `project-delete-consultations.test.ts` (which checks only foreign keys) could not
catch them. `deleteProjectRows` (`apps/server/src/projections/projects.ts:35`) does not mention them today.

## 3. Design

### 3.1 `merge-check-queue.ts`: the `land` step becomes "prepare per entry, then land all or send back"

Replace the body of `case 'land'` and `dispatchLanding` with this shape (names are suggestions):

```ts
case 'land': {
  if (!result.tested) break;
  for (const f of step.baseFailing) toJudge.push(() => reportBaseFailure(ctx, lane, batch, baseTree, f, open[0]));
  await ctx.store.append(events, { tx });          // MergeCheckBatchFinished: always written, as today
  return landOrSendBack(ctx, tx, lane, batch, open, result.tested, { baseFailing: step.baseFailing, flaky: step.flaky });
}
```

```ts
type Prepared = { e: Row; card: Row; land: MergeCheckLandPayload['cards'][number]; events: AppendInput[] };
type Dropped = { e: Row; card: Row | null; why: string; kind: 'held' | 'error' };

async function landOrSendBack(ctx, tx, lane, batch, open, tested, reported): Promise<string | 'advance'> {
  await tx.query('SAVEPOINT merge_check_landing');
  const ready: Prepared[] = [];
  const dropped: Dropped[] = [];
  for (const [i, e] of open.entries()) {
    const sp = `merge_check_entry_${i}`;
    await tx.query(`SAVEPOINT ${sp}`);
    try {
      const card = await one(tx, 'SELECT * FROM cards WHERE id=$1', [e.card_id]);
      if (!card) throw new Error('the card no longer exists');
      const held = await orderGateRefusal(tx, card);          // the one order gate of every landing path
      if (held) { await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`); dropped.push({ e, card, why: held.message, kind: 'held' }); continue; }
      const p = await prepareEntry(ctx, tx, lane, card, e, tested, reported); // finalizePayload + FinalizeRequested + green note, appended here
      await tx.query(`RELEASE SAVEPOINT ${sp}`);
      ready.push(p);
    } catch (err) {
      await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      ctx.log.error({ err, cardRef: e.card_ref, batchId: batch.id }, 'merge-check entry could not be landed');
      dropped.push({ e, card: await one(tx, 'SELECT * FROM cards WHERE id=$1', [e.card_id]), why: errText(err), kind: 'error' });
    }
  }
  if (dropped.length) {
    // nothing lands from this result: the rest was never tested without the dropped cards
    await tx.query('ROLLBACK TO SAVEPOINT merge_check_landing');   // undoes the FinalizeRequested of the ready ones
    await ctx.store.append(sendBackEvents(lane, dropped, open, ctx.clock.now()), { tx });
    await tx.query('RELEASE SAVEPOINT merge_check_landing');
    return 'advance';                                               // the lane tests the rest at once
  }
  // the chain: one command, one MergeCheckLandingRequested (as dispatchLanding does today)
  …enqueueRunnerCommand('mergecheck.land', …) + append MergeCheckLandingRequested…
  await tx.query('RELEASE SAVEPOINT merge_check_landing');
  return batch.workstation_id;
}
```

Details:

- **Per-entry work goes inside its savepoint**: card read, `orderGateRefusal`, `finalizePayload`, and the append of
  that card's `FinalizeRequested` plus the "Merge check green … landing exactly the tested result" message. Appending
  inside the savepoint means a failing projector or event of one card is caught and attributed to that card. This
  covers "dispatchLanding or the events it writes".
- **The explicit `orderGateRefusal` call comes before `finalizePayload`**, so a gate refusal is classed as `held` (a plain
  reason, an expected case) and not as an error. `finalizePayload` asks the gate again; in the same transaction it
  passes.
- **`sendBackEvents`** (project stream events via the existing `event(lane, …)` helper, card events via `cardMessage`):
  - for every dropped entry: `MergeCheckEntryWithdrawn` with `reason` = `'a dependency is not ready: <message>'` (held)
    or `'the landing could not be prepared: <error>'` (error), sliced to 500 characters. If the card row still exists,
    add `FinalizeFailed { cardId, action: e.action, error: <message>, conflictedFiles: [] }` and a card message.
    - held: `Not merged: ${held.message}. ${ref} left the merge check of ${branch}; the other cards of its batch are tested again without it.`
      The gate message already names the blocking refs, for example "GWP-12 waits for GWP-9 to land before it merges".
    - error: `Not merged: the merge check could not prepare ${ref} for landing (${error}). Nothing was merged; the other cards of its batch are tested again without it.`
  - for every other open entry: `MergeCheckEntryRequeued { reason: 'batch_discarded', batchCap: e.batch_cap ?? null,
    attempts: e.attempts, note: 'another card of the batch left the merge check before landing' }`. They keep their
    `position`, so they are next in the lane.
  - Reuse: make `orderHeldEvents` in `finalize.ts` exported with `deskItemId` optional (its two callers keep passing
    `item.id`; the `FinalizeFailed` schema already has `deskItemId` optional). Use it for the held case, so the
    "Not merged: …" wording is the same on every landing path, and add the one merge-check sentence as a separate
    message or a suffix. Alternatively build the two events inline, as `untestableEvents` does. The builder picks one,
    but it must not copy the gate rules.
- **Batch-level failure** (after every entry is ready, `enqueueRunnerCommand` or the `MergeCheckLandingRequested`
  append throws): catch it at `merge_check_landing`, roll back to it, log it with the batch id and all refs, and requeue
  all entries with `reason: 'not_run'`, `attempts + 1` and note `the landing could not be requested: …`. When
  `attempts + 1 >= MERGE_CHECK_NOT_RUN_MAX`, also append `MergeCheckLanePaused` plus `pausedDeskItem` (both exist). The
  result is still written once, and a broken landing cannot loop without end; it reaches the Desk. This error has no
  single culprit, so the cards are not sent back.
- `onBatchResult`'s return type is unchanged (`string | null | 'advance'`), so `applyMergeCheckResult` and
  `RunnerHandlers.applyCommandResult` do not change. `'advance'` makes `applyMergeCheckResult` call `advanceLanes` after
  the commit, which dispatches the next batch (A, C) at once.
- `MergeCheckBatchFinished` stays before the outer savepoint, so the ABC batch is always recorded `done` / green and is
  never retried by the sweep.

### 3.2 `nextLaneJob`: same gate before a queued entry is tested (small, same helper)

In `nextLaneJob` (line 310), after `movedAwayEvents`, run `orderGateRefusal` on each remaining `queued` entry's card. A
held one gets the same `MergeCheckEntryWithdrawn` + `FinalizeFailed` + message (from the same helper as above), and is
removed from `queued` before `nextBatch`. This saves a test run when the dependency reopened before the batch was sent.
It is the same check through the same helper, not a new rule. It must not change any existing test, because none of
them has an unlanded dependency.

### 3.3 `projections/projects.ts`: `deleteProjectRows`

Add the four tables to the project-level deletes (for example next to `post_merge_suite_bugs`, before `cards` is
deleted). They have no foreign keys, so any position is valid:

```ts
// The merge-check queue of the project (migration 3071; no foreign keys).
for (const t of ['merge_check_entries', 'merge_check_batches', 'merge_check_base_results', 'merge_check_lanes'])
  await exec(tx, `DELETE FROM ${t} WHERE project_id=$1`, P);
```

Extend the doc comment ("…its merge-check queue…"). The deletion stays in the same transaction and touches only rows
with this `project_id`. No migration is needed.

Optional but recommended for the test: list every table named `merge_check_%` from `information_schema.tables`, so a
later `merge_check_*` table without cleanup fails the test.

### 3.4 Data model / API / protocol

No schema change. No new event type; existing payloads only (`MergeCheckEntryWithdrawn.reason` is free text,
`MergeCheckEntryRequeued.reason` uses existing enum values `batch_discarded` / `not_run`). No change to
`packages/shared`, `apps/runner` or `apps/web`. The runner protocol is unchanged.

## 4. Acceptance criteria → design → test

All new tests go in `apps/server/test/merge-check-queue.test.ts` (reuse `queueTogether`, `fakeService`, `serve`,
`landedRefs`, `cardRow`), except the delete test.

| AC | Design | Test |
|---|---|---|
| 1. A, B, C green; a dependency of B reopened during the check: A and C land, B back out, B's thread names the dep | §3.1 held path | **T1**: make card D and set it `status='done'` (before the cards run, so the dispatcher does not pick it). `queueTogether(['A','B','C'])`, then check that the first `mergecheck.run` has refs [A,B,C]. Insert `card_dependencies(card_id=B, depends_on_card_id=D, kind='code')` (check the column list in the migrations), then reopen D: `status='queued', stage='build', merged_into_working_at=NULL`. `serve(fakeService(() => []))`. Assert `svc.jobs[0].refs=[A,B,C]`, the next merge job refs `[A,C]`, `landedRefs(svc)=[A,C]`, A and C `done`, both entries `landed`; B's entry `withdrawn`; B `stage='finalize'`, `finalize_state='failed'`, `finalize_error` contains D.ref; a `thread_messages` body on B contains D.ref; no `mergecheck.land` payload contains B. |
| 2. No throw, the batch is not scheduled again | §2.4, §3.1 (BatchFinished before the savepoint) | In T1: `serve` calls `applyMergeCheckResult` directly, so a throw fails the test. Assert the ABC batch row `status='done'`. Move the clock past the deadline (or call `sweepMergeCheck(ctx())`) and assert that no `mergecheck.run` with refs [A,B,C] is queued again and the ABC batch is still `done`. |
| 3. Injected error in one entry: the others land, the failing one goes back, no retry until the deadline | §3.1 error path (savepoints) | **T2a (JS error)**: after the ABC batch is dispatched, `UPDATE cards SET branch_name=NULL WHERE id=B`, so `finalizePayload` throws `no_worktree`. **T2b (SQL error, proves the savepoint)**: install a temporary trigger on `events` `BEFORE INSERT` that does `RAISE EXCEPTION` when `NEW.type='FinalizeRequested' AND NEW.stream_id = <streamId.card(B)>`, and drop it in `finally`. In both, assert after `serve`: A and C landed (re-tested as [A,C]), B's entry `withdrawn` with the error reason, B `finalize_state='failed'` with a card message, the ABC batch `done`, and nothing requeued with `not_run`. |
| 4. The same result twice does not land twice | §2.4 (the existing guard, now reachable) | **T3**: one green card (or the A,C batch). Read the pending `mergecheck.run` command and call `applyMergeCheckResult` twice with the same command id, payload and result. Assert exactly one `mergecheck.land` runner command, one `MergeCheckLandingRequested` event and one `FinalizeRequested` per card. |
| 5. Project delete leaves no `merge_check_*` rows; another project is untouched | §3.3 | **T4** (in `project-delete-consultations.test.ts` or a new `project-delete-merge-check.test.ts` with the same `newProject` / `archiveAndDelete` helpers): insert rows into all four tables for project P1 and project P2 (direct SQL, random uuids, `org_id` of the world). Snapshot P2's rows, archive and delete P1, then for every table from `information_schema.tables WHERE table_name LIKE 'merge\_check\_%'` assert `count(*) WHERE project_id=P1` is 0 and P2's rows are equal to the snapshot. |
| 6. Existing tests, typecheck and lint | — | `merge-check-queue.test.ts`, `merge-check-projections.test.ts`, `merge-check-verdict.test.ts`, `project-delete-*.test.ts`, `finalize*.test.ts`, `dependency*`/`order-gate*` tests; then the full `apps/server` unit run, `pnpm -r typecheck`, `biome`. |

## 5. Risks and traps

- **Do not land a subset of a tested batch.** It must look like `cancelLeftJob`: drop, requeue, re-test. Landing A+C
  from the ABC result breaks the GWP-592 rule "exactly the tested result lands" (and the runner would answer
  `treeMismatch`).
- **Roll back the ready entries' `FinalizeRequested`.** If they stayed, A and C would show `finalize_state='running'`
  with no landing. Rolling back to `merge_check_landing` handles that; T1 should assert A and C are `checking` (not
  `running`) between the two jobs, or simply that they end `done`.
- **Savepoint names**: use fixed names per index (`merge_check_entry_${i}`), never ids or refs in SQL text. Release
  every savepoint on success.
- **Logging**: `ctx.log.error({ err, cardRef, batchId }, …)`. This follows the module's pino style
  (`ctx.log.warn({ err, lane }, …)`).
- **Same file as GWP-664 and GWP-690** (same group, queued after this one): `onBatchResult`, `advanceLane`,
  `nextLaneJob`. Keep the change local to the `land` case, a new helper or two, and the `nextLaneJob` filter, so those
  cards rebase easily.
- `baseFailingFor` takes a `done` non-base batch as "landed" by tested tree. The ABC batch is `done` but did not land.
  That is harmless (no later job has the ABC tree as its base) and the base-moved path already has the same case; leave
  it.
- The fake service in `serve` builds trees from the ref lists, so the [A,C] re-test gets its own tree. No helper change
  is needed.

## 6. Recommendation

Build §3.1–§3.3 as one change on `development` in `apps/server` only:

- Use `orderGateRefusal` as the per-entry gate.
- A held or failing entry gets `MergeCheckEntryWithdrawn` + `FinalizeFailed` + a plain card message (the existing
  order-held refusal, not `MergeCheckFailed`).
- The other entries are requeued `batch_discarded` and re-tested together, then land.
- Per-entry savepoints inside the one result transaction, and a capped requeue for a batch-level landing failure.
- Four `DELETE … WHERE project_id=$1` lines in `deleteProjectRows`.
- Tests T1–T4.
