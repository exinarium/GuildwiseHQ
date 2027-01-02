# GWP-664 Merge check queue: a lane never stands still without telling anyone

Design report. Repository GuildwiseHQ, `apps/server` (plus additive schema fields in `packages/shared`), built on the
GWP-592 branch (`guildwise/gwp-592-merge-check-2-5-merge-queue-before-final`, read at `1b1067724`). Line numbers below are
from `apps/server/src/commands/merge-check-queue.ts` on that branch. GWP-592 has since landed on `development` and the
file is byte-identical to `1b1067724` (see section 10), so the line numbers still hold.

## 1. The question

The GWP-592 queue can stop a lane with nobody told, in four known ways and an unknown number of other ways:

1. The lane's workstation no longer offers `merge-check:1` (offline, capability withdrawn, removed). Its cards stay in
   Finalize on "checking", and nobody is told.
2. A red batch of one runs a confirm step, but no confirmed suite matches the failing suite name. The entry stays in
   `testing` for ever.
3. `unknown_base`, but `failingTests` finds no suite (for example a renamed suite). The entries are queued again without
   a baseline job, and the lane goes round for ever, running the full suites each round.
4. `LATEST_PAUSE_ITEM` filters `desk_items` on `subject_key` only, so it does not use the `(org_id, subject_key)` index.

Wanted: fix each case, add a general no-progress guard that reports once, and keep the rule that nothing lands without
a green result for its entry.

## 2. Findings (the GWP-592 code as it is)

### 2.1 Case 1: workstation lost

- A lane has no workstation of its own. Each entry carries `workstation_id` = the card's **home workstation** at queue time
  (`queuedEvents`, l.173). `nextBatch` (merge-check-verdict.ts l.105) builds a batch from the first queued entry and the
  consecutive entries on the same workstation.
- `nextLaneJob` l.333-337: when the **first** queued entry's workstation lacks `merge-check:1` or `merge-check-land:1`,
  it returns `null`. No event, no Desk item, no note. Every later entry of the lane waits behind it too (head-of-line
  block), even entries homed on a workstation that works.
- `hasCapability` reads `workstation_capabilities`. That row is only rewritten on a runner `hello`
  (handlers.ts l.1455), so **an offline workstation still "has" the capability**. The lane then dispatches to it: the
  `mergecheck.run` command expires undelivered after `MERGE_CHECK_DELIVERY_MS` (10 min; `claimPendingCommands` never hands
  out an expired command), but the batch's own deadline is delivery + queue + job limit = **190 min**. Only then does the
  sweep turn it into `not_run`. Three attempts before the pause means about **9.5 hours** of silence.
- A removed (retired) workstation, or one that stops serving the org, sends `CardRehomed` for its open cards
  (workstation-retire.ts l.311, workstation-serving.ts l.330). The projection clears `home_workstation_id` and
  `branch_name`, but leaves `finalize_state='checking'`. `movedAwayEvents` only checks `finalize_state`, so the entry
  stays queued for good, pointing at a workstation that will never come back.
- **Card branches are only in the home workstation's clone.** A card branch is pushed only for a PR. The GWP-592 design
  (A1) says so, and the runner code confirms it: `mergeOnto` fetches `origin <branch>` / `origin <commit>` and fails with
  "not available in the workstation's clone", and `landChain` needs the card's worktree. So **another workstation cannot
  test or land a card whose branch lives on A.** The ledger ruled on GWP-359 that pushing card branches to origin reverses
  the private-push model and is the owner's call, not the architect's. Jobs with no card merges (the arming job and the
  baseline job) could run anywhere, but they are not what holds cards.

### 2.2 Case 2: confirm finds no test (l.843-857)

`events` (the `MergeCheckBatchFinished`) is appended at l.845. When `tests.length === 0`, the code clears `events` and
`break`s with `next = 'advance'`. The batch is finished, but the entry is still `testing`. `nextLaneJob` only takes
`queued` entries, and `movedAwayEvents` only looks at `queued` ones, so the entry (and its card, `checking`) stays there
for ever. The other cards of the lane go on.

### 2.3 Case 3: unknown_base without a suite (l.822-834)

Every open entry is requeued (`batch_discarded`, attempts unchanged) and appended. Then, when `tests.length === 0`,
`'advance'` follows. The next round runs the same cards, gets `unknown_base` again, and so on. This is an unbounded loop
that runs the full suites every round.

### 2.4 Case 4: LATEST_PAUSE_ITEM (l.963)

`(SELECT d.status FROM desk_items d WHERE d.subject_key = ... ORDER BY d.created_at DESC LIMIT 1)`. Indexes are
`desk_items_subject_key_idx (org_id, subject_key) WHERE subject_key IS NOT NULL` (3028) and the partial open-only
`desk_items_subject` (2122). Without `org_id` neither index can be used as a key. The first caller
(`resumeOrphanedPauses`) already joins `projects p`. The second (l.983) has no org column in scope.

### 2.5 Other silent stops found while reading (fed into the general guard)

- `nextLaneJob` l.340: `suites.length === 0`. If the project's confirmed suites are removed while cards are queued, it
  returns null for good.
- Entries in `landing` whose `mergecheck.land` command is `sent` to a runner that hangs: the sweep only resends on
  `failed`, `expired` or answered-but-unapplied, so the entries stay `landing` and block the lane (l.317).
- A `landing` on a workstation that went away blocks the whole lane (l.317) until it comes back.
- The existing pause item is written as a raw `DeskItemCreated` (`pausedDeskItem`, l.993) with no coalescing. Today it
  cannot repeat, because a paused lane does not advance. New pause causes must not change that.

## 3. Options for case 1

| Option | What | Verdict |
|---|---|---|
| A. Dispatch the stuck cards to workstation B | Literal reading of the card | **Not possible**: B has no card branch (2.1). B's service would answer `not_run`/`checkout`, three times, and then pause with a misleading cause. Landing on B is impossible too. |
| B. Push card commits to a hidden ref on origin at queue time, so any workstation can test and land them | Makes A possible | Reverses the private-push model (ledger, GWP-359): **owner decision**, and a runner change (the card says `apps/runner` is not touched). Out of scope. Listed for the owner. |
| C. **The lane goes on around the lost workstation**: entries whose workstation is unavailable are *held* (they keep their places). Every other entry of the lane is tested and landed on its own home workstation. A job running on a lost workstation is ended at once (not after 190 min). When nothing in the lane can move, the lane pauses with one Desk item. It resumes by itself when the workstation is back. Entries whose card was rehomed (workstation removed) leave the queue with a `FinalizeFailed` that says why. | **Recommended.** Server only, safe (2.1), and meets the intent: the lane never stands still unannounced, and comes back without the owner. |

**Deviation from AC 1a (stated plainly, as for GWP-359):** "the lane's entries are dispatched to that workstation"
becomes "the lane's other entries (homed on a workstation that offers the check) are dispatched and land with a real
result. The entries homed on the lost workstation are held with one Desk item and go on when it comes back. A running
job on the lost workstation is ended at once and its entries requeued." Moving a card whose branch lives only on A to B
needs option B, which is the owner's call.

## 4. Design

### 4.1 Data model (one new migration, after the highest number on development at build time)

```sql
-- Why a merge-check lane is paused (NULL: not paused, or paused by an older event)
ALTER TABLE merge_check_lanes ADD COLUMN IF NOT EXISTS pause_cause text;
-- The last time anything happened to an entry (queued, sent, started, finished, requeued, landing): the stall guard
ALTER TABLE merge_check_entries ADD COLUMN IF NOT EXISTS progress_at timestamptz;
UPDATE merge_check_entries SET progress_at = COALESCE(finished_at, started_at, queued_at) WHERE progress_at IS NULL;
```

Projections (`apps/server/src/projections/merge-check.ts`):

- `merge_check_entries.progress_at`. Set it to `p.at` on `MergeCheckQueued`, on `MergeCheckBatchDispatched` (the
  entries in `entryIds`) and on `MergeCheckLandingRequested` (`entryIds`). Set it to `p.at` on `MergeCheckBatchStarted`
  and `MergeCheckBatchFinished` (the entries with `batch_id = p.batchId`). Set it to `e.createdAt` on
  `MergeCheckEntryRequeued`. Event `created_at` comes from the server clock (`pg-event-store.ts` l.110), so the
  `ctx.clock.setOffset` tests see the same clock. If the projection rebuild lists columns, add the new ones there.
- `merge_check_lanes.pause_cause`. `MergeCheckLanePaused` sets it to `p.cause ?? null`. `MergeCheckLaneResumed` sets it to
  NULL.

Shared events (`packages/shared/src/events/merge-check.ts`; additive, so old events still parse):

- `MergeCheckLanePaused` gets `cause: z.enum(['not_run', 'limit', 'no_workstation']).optional()`.
- `MergeCheckEntryRequeued.reason` gets the new value `'workstation_lost'`.

`apps/web` reads neither field, so it needs no change.

### 4.2 Named constants (in `merge-check-queue.ts`, next to `MERGE_CHECK_DELIVERY_MS` and the other timings)

```ts
/** A workstation not connected and not seen for this long cannot run or land a merge check (a runner restart is shorter). */
export const MERGE_CHECK_WORKSTATION_GRACE_MS = MERGE_CHECK_DELIVERY_MS; // 10 min: an undelivered command expires then too
/** An open entry with no progress of its own or of its lane for this long is reported once on the Desk (the backstop). */
export const MERGE_CHECK_STALL_MS = 2 * 60 * 60_000;
```

2 h: once a running batch inside its deadline and a paused lane are excluded (4.7), a healthy lane never goes 2 h without
an event. Dispatch happens in the same transaction as the previous result, the sweep runs every pass, and a landing takes
minutes. 2 h is still short enough that a card does not sit unseen for half a working day. The not_run limit stays
`MERGE_CHECK_NOT_RUN_MAX` (merge-check-verdict.ts); there is **no new limit**.

### 4.3 Workstation availability (server only)

```ts
/** The workstation can run and land a merge check now: active, both capabilities, connected or seen within the grace. */
async function workstationAvailable(db: Queryable, workstationId: string, now: Date): Promise<boolean> {
  return !!(await one(db,
    `SELECT 1 FROM workstations w JOIN workstation_capabilities c ON c.workstation_id = w.id
      WHERE w.id=$1 AND w.status='active' AND $2 = ANY(c.capabilities) AND $3 = ANY(c.capabilities)
        AND (w.connected OR w.last_seen_at > $4)`,
    [workstationId, MERGE_CHECK_CAPABILITY, MERGE_CHECK_LAND_CAPABILITY,
     new Date(now.getTime() - MERGE_CHECK_WORKSTATION_GRACE_MS).toISOString()]));
}
```

It replaces the two `hasCapability` calls in `nextLaneJob`. `mergeCheckRoute` is unchanged: entering the queue still
only needs the capabilities, and a card that enters while its workstation is offline is simply held. Cache the answer per
workstation within one `advanceLane` call, because a lane's entries are spread over a few workstations at most.

### 4.4 Case 1: `advanceLane` / `nextLaneJob`, all under the existing `lockLane`

1. **Running job on a lost workstation** (in `advanceLane`, before `cancelLeftJob`). If `running` and
   `!workstationAvailable(running.workstation_id)`, end the job now with `lostJobEvents`:
   - `MergeCheckBatchFinished`: `status:'not_run'`, `verdict:'not_run'`, `reasonKind:'unavailable'`, and
     `reason:'<ws name> went offline or stopped offering the merge check (merge-check:1)'`.
   - For every `testing` entry of the batch: `MergeCheckEntryRequeued`, `reason:'workstation_lost'`, the same attempts
     (not a service failure, so it does not count toward the not_run limit), and a note.
   - `enqueueRunnerCommand(..., 'mergecheck.cancel', { jobId }, expiry)`, so a returning runner drops the job.
   - A late answer is ignored by the existing guard (`batch.status !== 'running'`, l.666). The entries are then *held*
     (step 3). A `base` job is just finished: it has no entries.

   Also: a running job whose `mergecheck.run` command is still `pending` past its `expires_at` was never picked up and
   never will be. End it through the existing path as a not_run attempt, by calling the same
   `applyMergeCheckResult(ok=false, 'the workstation did not pick up the merge check job')` the deadline sweep uses
   (sweep, step 4.7). That turns 190 min into about 10.
2. **Rehomed cards** (in `nextLaneJob`, next to `untestable`). For queued entries whose card's `home_workstation_id` is not
   the entry's `workstation_id` (`CardRehomed` cleared it): reuse `untestableEvents`, with a reason parameter.
   `MergeCheckEntryWithdrawn` gets `'the card's workstation was removed: its branch is gone'`, and `FinalizeFailed` gets
   "the merge check cannot test REF: its branch was on WS, which was removed or no longer serves the organization.
   Nothing was merged." Make `untestableEvents(tx, lane, entries, now, why)` take the reason, so there is no copy.
3. **Held vs ready.** `queued` (after the withdrawals) is split into `ready` (home workstation available) and `held`.
   `nextBatch(ready, cap)` runs on `ready` only. Entries keep their positions. A ready entry of another workstation may now
   pass a held one. This is safe because every batch is tested on origin's newest tip, and the landing checks the base and
   the tree and pushes fast-forward only (GWP-592 4.7). It only bends GWP-592's first-come order past a workstation that
   cannot run. Write that in the doc comment of `nextLaneJob`.
4. **Telling.** Let `blocked` = held queued entries plus `landing` entries whose landing workstation is unavailable.
   - If `blocked` is not empty, make sure the lane's one pause item exists with cause `no_workstation`
     (`ensurePauseItem`, 4.6). Its body names the lane (repo and branch), the waiting cards (refs, at most 20, then
     "and N more"), the workstation(s) and the cause: "WS is offline / no longer offers the merge check (merge-check:1).
     A card branch is only on its home workstation, so no other workstation can test these cards. Nothing lands
     untested. When WS is back with the merge-check service, the lane goes on by itself and this item closes."
   - If nothing in the lane can move (no `ready` entry, no running job, nothing landing on an available workstation), also
     append `MergeCheckLanePaused{cause:'no_workstation', reason}`. The lane is paused.
   - If `blocked` is empty and the lane's open pause item has `data.mergeCheck.cause === 'no_workstation'`, append
     `DeskItemResolved` (system, `acknowledged`, note "The workstation offers the merge check again; the waiting cards
     are tested now.").
5. **Auto-resume** (sweep, 4.7, `resumeReturnedLanes`). Take each lane with `paused AND pause_cause='no_workstation'`,
   and under `lockLane` recompute `blocked`. If any blocked entry's workstation is available again, or no blocked entry is
   left (withdrawn, moved away), append `MergeCheckLaneResumed` and the `DeskItemResolved` of its open pause item. Then
   `advanceLanes` runs as today. The existing `Resumed` projection resets `attempts` of queued entries, which is fine
   because the cause was fixed outside the queue. The owner's "It is fixed: test again" answer still works too: it resumes,
   and if the workstation is still gone the next advance raises a fresh item.

### 4.5 Cases 2 and 3: count as a not_run attempt (`onBatchResult`)

Pull the body of `case 'requeue'` (l.897-925) into a local helper, so all three paths share one limit and one ending:

```ts
/** Requeue every open entry; a not_run round counts one attempt and pauses the lane at MERGE_CHECK_NOT_RUN_MAX. */
const requeueAll = async (s: Extract<LaneStep, { kind: 'requeue' }>, note: string): Promise<boolean /* paused */> => {
  for (const e of open)
    events.push(requeue(e, s.reason, note, e.batch_cap ?? null,
      Number(e.attempts ?? 0) + (s.reason === 'not_run' ? 1 : 0)));
  if (s.pause) events.push(...(await pauseLaneEvents(tx, lane, s.reason, note)));
  return s.pause;
};
const notRun = () => laneStep(ctxBatch, { ...judged, verdict: 'not_run' }) as Extract<LaneStep, { kind: 'requeue' }>;
```

(`laneStep` with verdict `not_run` gives `{kind:'requeue', reason:'not_run', pause: attempts+1 >= MAX}`: the existing
rule, reused, not copied.)

- **Case 2 (confirm).** Work out `tests` *before* appending. If `tests.length === 0`, call
  `requeueAll(notRun(), 'the confirm run found no confirmed suite named X (renamed or removed?)')`. Set `next = null`
  when it paused, else `'advance'`, then `break`. The entry is never left in `testing`. `entry.result.firstFailing`
  can stay, because it is only read for a `confirm` batch. `!result.tested` cannot happen here (`judgeBatch` gives
  `not_run` without `tested`), but keep it in the same branch.
- **Case 3 (baseline).** Work out `tests` *before* pushing the `batch_discarded` requeues. If `tests.length === 0`, call
  `requeueAll(notRun(), 'cannot check the working branch alone: no confirmed suite named X (renamed or removed?)')`
  instead of the `batch_discarded` requeues, then `break`. Otherwise do what the code does today.
- `case 'requeue'` itself calls `requeueAll(step, note)`.
- The armed-lane baseline pause (l.766-782) switches from `pausedDeskItem` to `pauseLaneEvents(tx, lane, cause, note)`.

### 4.6 One pause item per lane (`pauseLaneEvents`, `ensurePauseItem`)

Both helpers replace `pausedDeskItem`. Keep the subject `pausedSubjectKey(lane)`, the subkind
`MERGE_CHECK_PAUSED_SUBKIND` and the option `fixed`, so the GWP-592 answer, decide and resolve wiring in desk.ts and the
existing tests stay as they are. Store the cause in `data.mergeCheck.cause`.

- `ensurePauseItem(tx, lane, cause, title, body)`: `openItemForSubject(tx, lane.orgId, subject)` (reused from
  desk-coalesce.ts).
  - An open item with the same cause: nothing (no repeat counter on every sweep).
  - An open item with another cause: `DeskItemResolved` (system, `acknowledged`, "Replaced by an up-to-date notice.",
    the same wording as workstation-notices.ts), plus a new item.
  - No open item: a new `DeskItemCreated`, as `pausedDeskItem` writes it today, with the new body per cause.
- `pauseLaneEvents(tx, lane, cause, note)`: `MergeCheckLanePaused{…, reason, cause}` plus `ensurePauseItem`.
- The title and body per cause: `not_run` and `limit` keep today's text; `no_workstation` uses the text in 4.4.

`raiseOrCoalesce` is not used for the pause item: it always writes `options: []` and a `DeskItemRepeated`, and the pause
item needs the `fixed` option and no repeats. The stall item below uses it.

### 4.7 The sweep (`sweepMergeCheck`), new order

1. Stale running jobs (deadline passed), as today.
2. **New.** Running jobs whose `mergecheck.run` command is `pending` and past `expires_at` go through the same
   `applyMergeCheckResult(ok=false, 'the workstation did not pick up the merge check job')`. Jobs on a lost workstation
   are ended inside `advanceLane` (4.4.1), so this needs no special case.
3. Landings to resend, as today.
4. `resumeOrphanedPauses()`, with the org-filtered subquery (4.8).
5. **New:** `resumeReturnedLanes()` (4.4.5).
6. `advanceLanes()`, as today.
7. **New:** `reportStalledEntries()`, the general guard:

```sql
SELECT e.*, p.org_id FROM merge_check_entries e JOIN projects p ON p.id = e.project_id
 WHERE e.status IN ('queued','testing','green','landing')
   AND NOT EXISTS (SELECT 1 FROM merge_check_lanes l WHERE (l.project_id,l.repo_id,l.branch)=(e.project_id,e.repo_id,e.branch)
                    AND l.paused)                                         -- the lane's own item already names it
   AND NOT EXISTS (SELECT 1 FROM merge_check_batches b WHERE (b.project_id,b.repo_id,b.branch)=(e.project_id,e.repo_id,e.branch)
                    AND b.status='running' AND b.deadline_at > $1)        -- a job inside its deadline is progress
   AND GREATEST(e.progress_at,
         (SELECT max(x.progress_at) FROM merge_check_entries x
           WHERE (x.project_id,x.repo_id,x.branch)=(e.project_id,e.repo_id,e.branch))) < $2   -- $2 = now - MERGE_CHECK_STALL_MS
```

The subquery uses the existing index `merge_check_entries_lane` for the open part. For each row, subject
`merge_check_stalled:<entryId>`:
- **Raise once.** Raise when `anyItemForSubject` finds nothing, or when the newest item is closed and
  `e.progress_at > item.created_at` (the entry moved and stalled again). Extend `anyItemForSubject` to also return
  `created_at`. That change only adds a field, so every caller keeps working.
- **Create** with `raiseOrCoalesce`: kind `'alert'`, subkind `'merge_check_stalled'`, `cardId`, `projectId`, and a title
  like "REF has made no merge-check progress for 2 hours". The body gives the status, the lane, the last note, the home
  workstation, and that nothing lands untested.
- **Resolve.** In the same pass, resolve (system, `acknowledged`) the open `merge_check_stalled` items whose entry is
  closed or has `progress_at > created_at`.

This is reported "whatever the cause": the known causes (lost workstation, suites removed, a hung landing, a dropped
event) and the unknown ones.

### 4.8 Case 4: LATEST_PAUSE_ITEM

```ts
/** The status of a lane's newest pause item (null: the lane has none). `org` is the SQL of the lane's org id. */
const latestPauseItem = (org: string) => `(SELECT d.status FROM desk_items d
   WHERE d.org_id = ${org}
     AND d.subject_key = 'merge_check_paused:' || l.project_id || ':' || l.repo_id || ':' || l.branch
   ORDER BY d.created_at DESC LIMIT 1)`;
```

The first query uses `latestPauseItem('p.org_id')` (it already joins `projects p`). The per-lane recheck uses
`latestPauseItem('$4::uuid')` with `lane.orgId`. The subject contains the project id, and a project belongs to one org,
so the results are the same. The filter only lets the planner use `desk_items_subject_key_idx`.

### 4.9 Safety (requirement 6)

Only `case 'land'` (a `green` judged result for exactly those entries) calls `dispatchLanding`. None of the new paths
(lost job, held, paused, requeued as not_run, withdrawn on rehome, stall report, auto-resume) appends
`MergeCheckLandingRequested` or enqueues `mergecheck.land`. An ended job's late green answer is dropped by the existing
`status !== 'running'` guard. Resuming only lets `nextLaneJob` dispatch a *test*. Landing events per card still go through
`applyFinalizeResult`, unchanged. All lane state changes run under `lockLane`; `reportStalledEntries` writes only Desk
events.

## 5. Files

| File | Change |
|---|---|
| `apps/server/src/commands/merge-check-queue.ts` | constants (4.2); `workstationAvailable`; `lostJobEvents` in `advanceLane`; rehome withdrawal, held/ready and the item ensure/resolve in `nextLaneJob`; `requeueAll` and cases 2 and 3 in `onBatchResult`; `pauseLaneEvents`/`ensurePauseItem` replacing `pausedDeskItem`; `latestPauseItem(org)`; the sweep steps `resumeReturnedLanes`, the expired-command end and `reportStalledEntries` |
| `apps/server/src/commands/desk-coalesce.ts` | `anyItemForSubject` also returns `created_at` (additive) |
| `apps/server/src/projections/merge-check.ts` | `progress_at`, `pause_cause` |
| `apps/server/migrations/<next>_merge_check_progress.sql` | the two columns plus the backfill (4.1) |
| `packages/shared/src/events/merge-check.ts` | `cause` (optional) on `MergeCheckLanePaused`; `'workstation_lost'` in the requeue reasons |
| `apps/server/test/merge-check-queue.test.ts` | the new tests (6) |

Not touched: `apps/runner`, `apps/web`, `merge-check-verdict.ts` (reused as it is).

## 6. Tests (apps/server/test/merge-check-queue.test.ts; `AOM_TEST_RUN_ID=gwp664$RANDOM npx vitest run <file>`)

Reuse GWP-592's helpers: `finalize()`, `armLane()`, `pausedLane()`, `fakeService`/`serve`, `result()`, `q()`, and
`ctx().clock.setOffset` for time. Lose a workstation with SQL:
`UPDATE workstation_capabilities SET capabilities = array_remove(...)`, or
`UPDATE workstations SET connected=false, last_seen_at = now - 1h`. Bring it back with the reverse SQL, or with a new
hello. A second workstation of the org comes from the test harness's pairing helper (the builder picks the one the server
tests use for two workstations). **Every test asserts the safety rule at the end:** no `runner_commands` row of type
`mergecheck.land` and no `MergeCheckEntryLanded` for an entry without a green `MergeCheckBatchFinished`.

| # | Test | Acceptance criterion |
|---|---|---|
| T1 | Card X homed on A is first in the lane, card Y homed on B second. A drops `merge-check:1`. Sweep: Y is dispatched to **B** and lands on green; X is held; exactly one open `merge_check_paused` item with cause `no_workstation` names X, A and `merge-check:1`; the lane is not paused. | AC 1a (per the deviation in 3), AC 8 |
| T1b | A job running on A; A goes offline past the grace. Sweep: the batch is `not_run` now (not after 190 min), X is requeued with reason `workstation_lost` and unchanged attempts, and `mergecheck.cancel` is queued for A. A late green answer from A is ignored, with no landing. | AC 1a, AC 8 |
| T2 | Only A, and A drops the capability. Sweep twice: the lane is paused with `pause_cause='no_workstation'`, and exactly **one** Desk item names the lane, the card refs and `merge-check:1`. No dispatch. | AC 1b |
| T3 | From T2, A offers the capability again. Sweep: the lane resumes without any Desk answer, the item is `resolved`, the card is dispatched to A, its green result lands. | AC 1c |
| T3b | A card whose workstation was retired (`CardRehomed`) is withdrawn with `FinalizeFailed` naming the reason. Nothing lands. | AC 1, AC 8 |
| T4 | Red alone, then the confirm finds no suite (the project's suite is renamed between the runs). The entry is `queued` (never `testing`) with attempts +1. Repeat to `MERGE_CHECK_NOT_RUN_MAX`: the lane is paused with exactly one item, cause `not_run`. | AC 2, AC 8 |
| T5 | `unknown_base`, and the failing suite name matches no confirmed suite. Attempts +1 per round, no baseline job dispatched; at the limit the lane is paused with exactly one item. The number of `cards` batches is bounded by the limit. | AC 3, AC 8 |
| T6 | Two orgs: a pause item with the same `subject_key` in each. `resumeOrphanedPauses` and the recheck see only their own org's item (org 1's lane stays paused while org 2's item is dismissed, and the other way round). The existing pause, resume and dismiss tests are unchanged and green. | AC 4 |
| T7 | An entry in `landing` whose land command is `sent` and never answered. Advance the clock by `MERGE_CHECK_STALL_MS + 1 min`, then sweep: exactly one `merge_check_stalled` item for that card. Sweep again: still one. A paused lane, or a lane with a running job inside its deadline, gives none. | AC 7 |
| T8 | The existing GWP-592 tests in the file still pass. `pnpm -C apps/server typecheck` and biome are clean. | AC 9 |

Run the projection tests (`merge-check-projections.test.ts`) and `merge-check-verdict.test.ts` too.

## 7. Risks

- **Order bend (4.4.3).** A card on a working workstation may land before an earlier card held on a lost one. This is
  safe, because the earlier card is tested on the newer base before it lands. Say it in the code comment and in the
  handoff.
- **Duplicate job after a short outage.** Ending a job on a lost workstation and later re-dispatching it may make A's
  service run the work twice when A was only away for longer than the grace. This costs time, not correctness, and
  `mergecheck.cancel` is queued for A.
- **Landing on a removed workstation.** Entries in `landing` for a retired workstation cannot be requeued safely (the push
  may have happened), so they stay. The pause item (blocked) and the stall guard both report them. The owner decides.
- **unknown_base with a known suite that keeps coming back** (for example a base that moves every round) is still
  unbounded. Every round runs real jobs and records progress, so the stall guard does not catch it. This is outside the
  card's case 3. A per-entry cap on baseline rounds would be a follow-up if it is ever seen.
- **Migration number.** Pick it at build time after the highest on development (3075 at the time of the assumption
  review; GWP-592's is 3071).

## 8. Assumptions about unlanded dependencies (GWP-592)

1. `merge-check-queue.ts`, `merge-check-verdict.ts`, the projections and the events land as on branch commit
   `1b1067724` (function names `advanceLane`, `nextLaneJob`, `onBatchResult`, `laneStep`, `pausedDeskItem`,
   `resumeOrphanedPauses`, `sweepMergeCheck`). *If they are renamed or moved, map the design by function; the logic does
   not change.*
2. Card branches stay only on their home workstation, and `mergecheck.run` and `mergecheck.land` need the home clone.
   *If GWP-592 (or a later owner decision) makes card commits reachable from origin, case 1 can really move: dispatch
   held entries with `workstationId` = an available workstation that serves the org, and drop the deviation.*
3. `MERGE_CHECK_NOT_RUN_MAX` (3) and the attempts semantics (`requeue` adds 1 for `not_run`, `MergeCheckLaneResumed`
   resets queued attempts to 0) stay. *If the limit moves, cases 2 and 3 follow it automatically through `laneStep`.*
4. The pause item keeps the subject `merge_check_paused:<project>:<repo>:<branch>`, the subkind `merge_check_paused`, the
   option `fixed`, and the desk.ts answer and resolve wiring. *If the subject changes, `latestPauseItem` and
   `ensurePauseItem` use the new one.*
5. `sweepMergeCheck` runs in the delivery pass (`delivery/triggers.ts`). *If it moves, the guard and auto-resume move
   with it.*
6. Migration 3071 creates `merge_check_lanes` and `merge_check_entries` with the columns read here (`queued_at`,
   `started_at`, `finished_at`, `workstation_id`). *Otherwise adjust the backfill.*

## 9. For the owner and the BA

- **Option B (3) is an owner decision.** Pushing card commits to a hidden ref on origin would let any workstation of the
  org test and land a card. It reverses the private-push model (ledger, GWP-359) and needs a runner change. Not done here.
- The card says it replaces **backlog item fe4e3eb0**. Please drop that item (no architect command for it).

## 10. Assumption review after GWP-592 landed (base `d45396238`)

All assumptions in section 8 hold; the design stands unchanged.

1. `git diff 1b1067724 HEAD` is empty for `merge-check-queue.ts`, `merge-check-verdict.ts`,
   `projections/merge-check.ts`, `packages/shared/src/events/merge-check.ts`, `desk-coalesce.ts`, `delivery/` and
   migration `3071_merge_check_queue.sql`. Every function the design names is there under the same name and line
   (`nextLaneJob` l.310 with the `hasCapability` calls at l.334-335, `onBatchResult` l.696, `LATEST_PAUSE_ITEM` l.963,
   `pausedDeskItem` l.993, `sweepMergeCheck` l.1435).
2. The runner's merge step still fails with "not available in the workstation's clone"
   (`apps/runner/src/merge-check/merge.ts`), and no landed change pushes card branches to origin. The new build-ahead
   stack work (stacked cards never reach Finalize) and the cancelled-commit refusal at landing do not change this. The
   AC 1a deviation stays.
3. `MERGE_CHECK_NOT_RUN_MAX = 3`; `laneStep` returns `pause: attempts + 1 >= MAX` for `not_run`; the
   `MergeCheckLaneResumed` projection still resets queued attempts to 0.
4. `pausedSubjectKey`, `MERGE_CHECK_PAUSED_SUBKIND` and the desk.ts wiring (`laneResumedEvents` at the answer, l.303, and
   at the resolve, l.688) are unchanged. The only desk.ts change since `1b1067724` adds the cancelled-dependency answer and
   does not touch the pause item.
5. `delivery/triggers.ts` still calls `sweepMergeCheck` in the delivery pass; migration 3071 has `queued_at`,
   `started_at`, `finished_at` and `workstation_id` on `merge_check_entries`. The highest migration on development is now
   3075, so the new migration takes a number after it.
