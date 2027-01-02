# GWP-592 Merge check 2/5: merge queue before finalize, batching and fault finding (design)

Status: design for the owner's approval before the build. Repository GuildwiseHQ, target branch `development`.
Depends on GWP-591 (merge-check service and sealed test box), **landed** (`508eebbc5`). Revision 2: the assumptions
about GWP-591 were checked against the landed code (section 0); the parts that changed are marked "(rev. 2)".

## 0. Assumption review after GWP-591 landed (rev. 2)

Checked against `packages/shared/src/runs/merge-check.ts`, `apps/runner/src/merge-check/{service,store,job,merge,client}.ts`,
`apps/runner/src/git/completion.ts` and `docs/investigations/GWP-591-...md`.

| # | Assumption | Holds? | What the landed code does | Change to this design |
|---|---|---|---|---|
| A1 | Service per workstation, merges only branches in that clone; runner announces `merge-check:1` | **Partly** | One service per workstation next to the runner (systemd unit `PartOf` the runner). `mergeOnto` uses the commit if it is in the clone, else fetches it from origin; merge card branches are not on origin, so a batch still needs one home workstation. `MERGE_CHECK_CAPABILITY = 'merge-check:1'` is defined in shared but **no runner announces it** and there is no runner command (GWP-591 design: "No server command yet"). | This card adds the announcement in `hello.capabilities` and the runner command (A2). `nextBatch` unchanged. |
| A2 | Server reaches the service through a runner command `mergecheck.run`; job `{base: origin-tip, cards[{cardId, branchName, sha}], suites}`, result `{baseSha, baseTree, steps[{cardId, cardSha, tree}], ...}` | **No** | The service is reached only over its local Unix socket (`MergeCheckClient`: `POST /v1/jobs`, `GET /v1/jobs/:id?waitMs=`, `DELETE`, `GET /v1/health`, `GET /v1/jobs/:id/logs/:name`). Job: `{jobId, purpose: merge|request|baseline, projectId, projectKey, repo{id,name,remoteUrlNormalized}, base{branch, commit}, merges[{ref, branch, commit}] (≤8), tests[{suite, files?}], testServices, projectPath, jobMinutes?}`. The base is an **explicit commit**. Result: `{status: done|conflict|timed_out|not_run|cancelled, reason, reasonKind, tested{base, merges[{ref,commit}], commit, tree} \| null, conflict{ref, files} \| null, suites[], attempts, startedAt, finishedAt, durationMs}`. Only the **final** tree, no per-step trees, no base tree. | This card builds the runner side: command `mergecheck.run` (handler resolves origin's tip, submits, long-polls, reports progress and the result). Server adapter maps `ref`↔`cardId`. Batches store `tested` instead of `steps`; base results keyed by the base tree that the runner handler adds (section 4.5, 4.7). |
| A3 | Service composes the candidate like the landing (rebase each card onto the base, then `--no-ff` merge), per-step trees | **No** | `mergeOnto` runs `git merge --no-ff` of each **un-rebased** card commit onto the running HEAD (default strategy ort), with a fixed `merge-check` identity, hooks off; it pins the result as `refs/merge-check/<jobId>` in the clone and returns only the final commit and tree. The landing (`executeCompletion`) rebases the card onto origin's tip first. | The fallback named in the assumption: **a queue landing does not rebase**. It merges the tested card commits (after the sign-off seal, which keeps every tree) in the same order onto the tested base, compares the **final** tree with `tested.tree`, then pushes once. The pinned commit itself is not pushed (its merge commits carry the `merge-check` identity). Section 4.7. |
| A4 | Service resumes after restart, re-runs an interrupted job, never reports a half run green, a result can be read more than once | **Yes** | Persisted store (`job.json`, `state.json`, `result.json` written once at the end); a `running` job is re-queued with `attempts + 1`; after 3 attempts `not_run`/`interrupted`. `POST` with an existing id and the same body returns the existing view (idempotent); a different body is `409`. Done jobs kept 14 days / last 500. | Runner handler must resubmit the **identical** job body: it asks `GET /v1/jobs/:id` first and only resolves the base and submits when the job is unknown (section 4.5). |
| A5 | Per-suite failing tests and masked output tails, optionally a full masked log | **Partly** | Suites are `PostMergeSuiteResult` + `outcome` + `files` + `log` (the **name** of a redacted full log, read with `GET /v1/jobs/:id/logs/:name` on the workstation only; kept for the last 50 jobs). The client has no `log()` method. | The runner handler reads the logs of red suites and sends them with the result (capped, already redacted by the service); the server attaches them to the red card. Add `MergeCheckClient.log(jobId, name)`. |
| A6 | `could_not_run` separate from `failed` | **Yes** | Suite outcomes `passed|failed|could_not_run|timed_out`; job `reasonKind` `checkout|interrupted|runner_error|unavailable|limit`. `mergeCheckVerdict` (shared) never gives green for a conflict, timeout, cancel, not-run or a suite that could not run. A job that ends on a limit says the limit was too small, "never a fault of the change". | Reuse `mergeCheckVerdict` inside `judgeBatch`. `timed_out` suites and `reasonKind: 'limit'` are never card faults (owner note on GWP-591 D3); section 4.6 "Limit". |

Also from the owner's note on the GWP-591 design (D3, item 4): "use the measured time to choose the batch size". The fixed
batch size of 4 (D4) becomes a size chosen from the lane's measured job time (section 4.6, D4 revised).

## 1. The question

Today the confirmed unit suites run only after a merge (`postmerge.run`, `apps/server/src/commands/post-merge-suites.ts`,
`apps/runner/src/checks/post-merge.ts`). A red result becomes a bug card after the fact, so two cards that are green on
their own can break the working branch together. This card moves the check in front of the merge:

- a queue per repository and working branch, entered before the last finalize step;
- each entry (or batch of entries) is merged onto the newest working branch in a throw-away checkout by the GWP-591
  service and the confirmed suites run there;
- green: exactly the tested result lands; red: the card goes back with the failing tests and the log and never lands;
- a red batch is split to find the card at fault, and the other cards still land;
- a failure that also happens on the working branch without the card does not hold the card: it is reported, and one fix
  card is opened or updated;
- the queue is stored on the server and survives restarts.

## 2. Findings (how it works today)

**Finalize path.** Three callers end in `queueExecute(tx, card, action, opts)` (`finalize.ts:233`), which sends
`finalize.execute` to the card's home workstation:
- `finalizeTail` (`finalize.ts:534`), used by the manager's button (`requestFinalize`), the BA (`baFinalizeEvents`,
  `ba-finalize.ts:96`) and "Finish anyway" (`resolveRequirementGapIn`);
- `resolveLargeMergeIn` (`finalize.ts:736`), after the owner approves a large merge on the Desk (it calls `queueExecute`
  directly, not through `finalizeTail`).

The card then sits in `status='waiting'`, `finalize_state='running'` (projection `testing.ts:296`). The runner's answer
comes back through `applyFinalizeResult` (`finalize.ts:994`), which writes `CardFinalized`, the full E2E suite card, the
worktree removal and, after the transaction, `queuePostMergeRun`.

**How the runner lands a merge** (`apps/runner/src/git/completion.ts`, `executeCompletion` line 154):
1. checks the card worktree: clean, head equals `expectedSha` (the reviewed commit), head equals the runner's own
   record of the branch, no commit that exists only on the local base, intake ref check;
2. reads origin's tip of the base (`localOnlyAtFinalize` → `baseRead`);
3. **rebases the card branch onto the base** (`rebaseOntoBase`) and signs off the commits (`sealBranch`, messages only);
4. `mergeLocked` (line 566): in the runner's private merge repository, `baseSha` from origin, `mergeTrees(base, card)`
   (merge-ort), `commitMerge` with parents `[base, card]` (a `--no-ff` merge commit), then a **plain push** of the merge
   commit to `refs/heads/<base>`. A plain push is fast-forward only, so the push already acts as a compare-and-swap on the
   base: if origin moved, the push is refused.
5. Idempotent: a branch already on the base reports its merge commit again (`alreadyLanded`, `isAncestorIn`).

Card branches are **not on origin** for a merge (a card branch is only pushed for a PR). They live in the home
workstation's clone. So a check that merges several cards needs every card branch on the same computer.

**The landed merge-check service (GWP-591, rev. 2).** `apps/runner/src/merge-check/`: a separate process with its own
systemd unit and cgroup limits, a persisted job queue (one job at a time by default), `mergeOnto` (un-rebased
`git merge --no-ff` per card onto the job's explicit base commit, pin `refs/merge-check/<jobId>`), the sealed box, and a
local HTTP API on a Unix socket in the runner data directory. The runner talks to it with `MergeCheckClient`; today only
`aom-runner merge-check run` (cli.ts:371) and the doctor probe use it. Shared types and `mergeCheckVerdict` are in
`packages/shared/src/runs/merge-check.ts`; `MERGE_CHECK_BATCH_MAX = 8` merges per job; purposes `merge`, `request`
(GWP-593) and `baseline` (the working branch alone).

**Post-merge code to reuse.**
- Suite selection: `unitSuites(integrationTestsOf(project), repoId)` (shared), the same list `postmerge.run` uses.
- Per-suite result shape: `PostMergeSuiteResultSchema` (outcome, failing tests with file/name/message, output tail
  already masked by the runner, duration); the merge-check suite result extends it.
- Verdict: `mergeCheckVerdict(result)` (shared), and the "fails only in known environment-only tests counts as passed"
  rule (`postMergeRunsOf`, line 741) with `knownFailureOf(knownList, repoId, suite, test)`.
- Fix cards: `judgeSuite(ctx, outcome, suite)` (`post-merge-bugs.ts:272`) keeps **at most one open card per repository
  and suite** (lock `post-merge-bug:<project>:<repo>:<suite>`, table `post_merge_suite_bugs`): it opens the card, or
  comments on the open one with new / still / no-longer failing tests, and ignores known environment-only failures.
  It skips a run it has already seen (`open.last_run_id === o.runId`).
- Lane locking and coalescing: `pg_advisory_xact_lock(hashtext('post-merge:<repo>:<branch>'))`, at most one running run
  per repository and branch (unique partial index), `dispatchWaiting`, stale sweep `sweepStalePostMergeRuns` called from
  `delivery/triggers.ts:229`.
- Everything is event-sourced: `post_merge_runs` is a projection of `PostMergeRun*` events (`projections/runs.ts`), with
  no foreign keys (a rebuild truncates cards). The new queue must follow the same pattern.
- Runner side: the `postmerge.run` command handler (submit, progress `started`, result) is the model for the new
  `mergecheck.run` handler.

**Back to the builder.** `testReworkEvents` (`test-rework.ts:57`) is the model: rework target from the workflow
(`testReworkTarget`), `rework_round + 1`, the stop-loss check (`limitReached` / `stopLossEvents`), and affinity to the
last builder (`affinityEvent`). The card projections that send a card back to Build (`InternalRefInHistory`,
`RequirementGapKeptOpen` in `projections/code-v6.ts`) reset the claim, `review_approvals` and `build_evidence`.

**Card state readers that must learn a new finalize state:** `isFinalizeWait` (`packages/shared/src/cards/columns.ts:37`),
the pending check in `commands/cards.ts:453`, the CHECK constraint on `cards.finalize_state`
(`migrations/0401_cards_testing.sql`: `awaiting_approval | running | failed`).

## 3. Options compared

### 3.1 Where the queue is entered
| Option | For | Against |
|---|---|---|
| A. Inside `queueExecute` | one place | `queueExecute` is also the landing step; the queue needs to call it on green, so it would recurse |
| **B. A new `requestLanding(tx, card, action, opts)` that replaces the two `queueExecute` call sites** (`finalizeTail`, `resolveLargeMergeIn`) | all four finalize paths go through it; approval and requirement gates stay where they are; `queueExecute` stays the plain landing used outside the queue | two call sites change |
| C. Before the merge approval | the owner approves a tested card | the approval can wait for hours, so the test would be stale and run again anyway |

Recommended: **B**. The queue sits after every gate (verdict binding, owner approval lapse, requirement gap, large-merge
approval) and right before the runner lands, which is "before the last finalize step".

### 3.2 How "exactly the tested result lands"
| Option | For | Against |
|---|---|---|
| A. Land as today and trust that the same inputs give the same tree | no runner change | the landing rebases, the service does not (rev. 2): trees can differ; breaks the hard constraint |
| **B. The landing carries the tested base commit and tested final tree; the runner refuses before touching the card if origin's base is not the tested base, composes the chain the way the service did (no rebase), and refuses before the push if the final tree differs** | a different tree can never be pushed; the fast-forward-only push closes the race between check and push | runner change in `completion.ts` |
| C. Push the service's pinned commit `refs/merge-check/<jobId>` | the tree is trivially identical | its merge commits carry the `merge-check@localhost` identity and "merge-check <ref>" messages, the card commits are not signed off, and the runner's identity, sign-off and protected-branch fallback would be bypassed |

Recommended: **B**.

### 3.3 Landing a green batch
| Option | For | Against |
|---|---|---|
| A. Land the cards one by one (several pushes) | no new runner command | the working branch passes through tips that were never tested; if landing stops half-way an untested tip stays |
| **B. Land the tested chain in one push**: one command on the home workstation prepares each card, stacks the merge commits in the private merge repository, checks the final tree, then pushes the last merge commit once | the working branch moves from the tested base straight to the tested result; the merge commits of the cards stay in history (like GitHub's merge queue and bors) | a new runner command and a split of `executeCompletion` into "prepare" and "merge chain" |

Recommended: **B** (owner decision D1). A single card is a chain of one, so there is one landing path.

### 3.4 Finding the card at fault
| Option | For | Against |
|---|---|---|
| A. Test every card alone and every prefix in parallel (GitHub-style speculative) | fast with many machines | one job at a time per service; n runs for every batch |
| **B. Bisect the front half**: a red batch of n is cut to its first ceil(n/2) entries and tested again; cut-off entries keep their place. A green front lands, and the rest is batched again on the new base. A red batch of one is the culprit. | about log2(n)+1 extra runs for one culprit; the order stays first-come-first-served; "green alone, red together" sends the later card back, as the card asks | runs are serial per working branch |
| C. Bors "retry each alone" | simple | n runs on every red batch |

Recommended: **B**. Worked examples in section 4.6.

### 3.5 Telling "not the card's fault" from the card's fault
| Option | For | Against |
|---|---|---|
| A. Always run the base too | always known | doubles every run |
| **B. Know the base from the last tested result, and run the base only when it is unknown**: the tree of the landed tip is the tested tree, so its failures are known ("base failures"); only after an outside push or on the first run is a `baseline` job run, limited to the failing suites (and failing test files, `tests[].files`) | no extra run in the common case | a small table of base results per lane and base tree |

Recommended: **B**. Checked **before** bisecting, so a base failure never sets off a bisection.

## 4. Design

### 4.1 Overview

```
BA / manager / Desk approval
        │  (all gates passed, action = merge, merge check on)
        ▼
requestLanding ──► MergeCheckQueued (card: waiting, finalize_state 'checking')
        │
        ▼                       lane = (project, repo, working branch), one job or landing in flight
advanceLane ──► batch of queued entries (same home workstation, ≤ lane cap) ──► runner command mergecheck.run
        │                                                    (runner: resolve origin tip, POST /v1/jobs, long-poll)
        │ ◄──────────────────────────────── MergeCheckBatchFinished ◄───────────────┘
        ├─ green ───────► mergecheck.land (one push of the tested chain) ─► CardFinalized per card (existing code)
        ├─ base failures only ─► report + one fix card per suite (judgeSuite) ─► treated as green
        ├─ red, n>1 ────► cap the front to ceil(n/2), test again (bisect)
        ├─ red, n=1 ────► MergeCheckFailed: back to Build with failing tests + log
        ├─ conflict ────► that card back to Rework (existing conflict route); the others test again
        ├─ limit ───────► entries stay queued, lane paused, Desk item (limit too small, never the card's fault)
        └─ not run ─────► entries back in the queue; after 3 tries a Desk item for DevOps; never landed untested
```

The queue is plain server code driven by events, the runner gateway and the delivery sweep. No agent runs in it.

### 4.2 When an entry is created

`requestLanding(tx, card, action, opts)` (new, `apps/server/src/commands/merge-check-queue.ts`) is called where
`queueExecute` is called today (`finalizeTail` and `resolveLargeMergeIn`). It queues when all of these hold:
- `action === 'merge'` (a pull request is merged by a person on the forge and is out of scope; see D3);
- `projects.merge_check_enabled` is true (new column, default true; GWP-594 adds the owner's switch and the warning);
- the repository has at least one confirmed unit suite (`unitSuites(...)` non-empty). With none, nothing can be
  tested: it lands as today, and the card message says "no confirmed unit suites: landed without a merge check".

Otherwise it calls `queueExecute` exactly as today. When it queues, `finalizeTail` returns a new state `'checking'`; the BA
message becomes "Recorded. ${ref} is in the merge check queue of ${branch} (place n); it lands when the check is green.
Finish now." The `FinalizeOutcome.state` union gets `'checking'`. The manager's `requestFinalize` returns it the same way.

The entry records the card's **expected head** (`opts.expectedSha`, else `card.head_sha`), the action, the home
workstation and the waiver text that `finalizeTail` would have posted, so the `FinalizeRequested` events written at landing
time are the same as today.

### 4.3 Data model (migration `apps/server/migrations/NNNN_merge_check_queue.sql`, next free number at build time)

```sql
ALTER TABLE projects ADD COLUMN merge_check_enabled boolean NOT NULL DEFAULT true;  -- GWP-594 adds the switch

ALTER TABLE cards DROP CONSTRAINT IF EXISTS cards_finalize_state_check;  -- name it from 0401 when building
ALTER TABLE cards ADD CONSTRAINT cards_finalize_state_check
  CHECK (finalize_state IN ('awaiting_approval','checking','running','failed'));

-- One row per card that entered the queue (projection of MergeCheck* events; no foreign keys).
CREATE TABLE merge_check_entries (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL,
  project_id      uuid NOT NULL,
  repo_id         uuid NOT NULL,
  branch          text NOT NULL,
  card_id         uuid NOT NULL,
  card_ref        text NOT NULL,           -- (rev. 2) the service names merges and conflicts by ref
  workstation_id  uuid NOT NULL,           -- the card's home workstation (its branch lives there)
  card_sha        text NOT NULL,           -- the head that may land (reviewed / approved)
  action          text NOT NULL,
  request         jsonb NOT NULL,          -- requestedBy, actor, waiver text: replayed into FinalizeRequested at landing
  status          text NOT NULL CHECK (status IN ('queued','testing','green','landing','landed','red','withdrawn')),
  position        bigint NOT NULL,         -- event seq of MergeCheckQueued: first come, first served; never changes
  batch_cap       int,                     -- bisection: the most entries a batch starting here may hold (null: lane cap)
  batch_id        uuid,                    -- current or last batch
  landing_id      uuid,
  attempts        int NOT NULL DEFAULT 0,  -- jobs that did not run (not_run / timed out on the server deadline)
  note            text,                    -- why it waits (shown on the board by GWP-595)
  result          jsonb,                   -- red: failing tests; green: base failures reported
  merge_commit    text,
  queued_at       timestamptz NOT NULL,
  started_at      timestamptz,             -- first time it was in a running batch
  finished_at     timestamptz,
  event_seq       bigint
);
CREATE UNIQUE INDEX merge_check_entries_one_open ON merge_check_entries (card_id)
  WHERE status IN ('queued','testing','green','landing');
CREATE INDEX merge_check_entries_lane ON merge_check_entries (project_id, repo_id, branch, position)
  WHERE status IN ('queued','testing','green','landing');

-- One row per service job: a batch of cards on a base, or a baseline job (the working branch alone).
CREATE TABLE merge_check_batches (
  id              uuid PRIMARY KEY,        -- = the service jobId
  org_id          uuid NOT NULL,
  project_id      uuid NOT NULL,
  repo_id         uuid NOT NULL,
  branch          text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('cards','base')),   -- service purpose 'merge' | 'baseline'
  entry_ids       uuid[] NOT NULL,         -- in order; empty for 'base'
  card_ids        uuid[] NOT NULL,
  workstation_id  uuid NOT NULL,
  command_id      uuid,
  status          text NOT NULL CHECK (status IN ('running','done','conflict','timed_out','not_run','cancelled')),
  base_sha        text,                    -- (rev. 2) the origin tip the runner resolved and the service tested on
  base_tree       text,                    -- (rev. 2) added by the runner handler (rev-parse <base>^{tree})
  tested          jsonb,                   -- (rev. 2) the service's `tested` {base, merges[{ref,commit}], commit, tree}
  suites          jsonb NOT NULL DEFAULT '[]',  -- MergeCheckSuiteResult[] (log names replaced by the attached logs)
  verdict         text,                    -- green | red | base_only | conflict | not_run | limit
  reason          text,
  reason_kind     text,
  attempts        int,                     -- the service's attempts (> 1 after a service restart)
  duration_ms     bigint,                  -- (rev. 2) feeds the batch size (4.6)
  deadline_at     timestamptz,
  requested_at    timestamptz NOT NULL,
  started_at      timestamptz,
  finished_at     timestamptz,
  event_seq       bigint
);
CREATE UNIQUE INDEX merge_check_batches_one_running ON merge_check_batches (project_id, repo_id, branch)
  WHERE status = 'running';

-- What fails on a working-branch tree without any queued card (from a tested landed tip or a baseline job).
CREATE TABLE merge_check_base_results (
  project_id  uuid NOT NULL,
  repo_id     uuid NOT NULL,
  branch      text NOT NULL,
  base_tree   text NOT NULL,
  suite_key   text NOT NULL,               -- lower(btrim(suite))
  failing     jsonb NOT NULL DEFAULT '[]', -- [{file, name}]
  source_batch_id uuid NOT NULL,
  reported    boolean NOT NULL DEFAULT false, -- the fix card was opened/updated for this tree
  event_seq   bigint,
  PRIMARY KEY (project_id, repo_id, branch, base_tree, suite_key)
);
```

(rev. 2) The per-step `steps` column is gone: the service returns one final tree. Base results stay keyed by tree,
because a landed tip is a new commit (the runner's merge commits) with the tested tree.

### 4.4 Events (`packages/shared/src/events/merge-check.ts`, registered like `events/run.ts`)

Lane events go on `streamId.project(projectId)`, card events on `streamId.card(cardId)`.

| Event | Payload (main fields) | Projection |
|---|---|---|
| `MergeCheckQueued` (card stream) | entryId, orgId, projectId, repoId, branch, cardId, cardRef, workstationId, cardSha, action, request, at | insert entry `queued`, position = seq; card `status='waiting', finalize_action, finalize_state='checking'` |
| `MergeCheckBatchDispatched` | batchId (= jobId), kind, entryIds, cardIds, workstationId, commandId, deadlineAt, at | insert batch `running`; entries `testing`, `batch_id`, `started_at` if null |
| `MergeCheckBatchStarted` | batchId, baseSha, deadlineAt, at | batch `started_at`, `base_sha`, deadline |
| `MergeCheckBatchFinished` | batchId, status, verdict, baseSha, baseTree, tested, suites, conflict?, reason, reasonKind, attempts, durationMs, at | batch row; base results upserted from the verdict (section 4.6) |
| `MergeCheckEntryRequeued` | entryId, reason (`split`, `base_moved`, `not_run`, `limit`, `batch_discarded`, `tree_mismatch`), batchCap, attempts, note | entry `queued`, cap, attempts, note |
| `MergeCheckLandingRequested` | landingId, entryIds, workstationId, commandId, baseSha, tree, at | entries `landing`, `landing_id` |
| `MergeCheckEntryLanded` | entryId, mergeCommit, at | entry `landed` |
| `MergeCheckFailed` (card stream) | entryId, batchId, cardId, toStage, failing (per suite, ≤50 tests), baseFailures, logTail, reworkNote | entry `red`; card back to `toStage` exactly like `InternalRefInHistory` (rework_round+1, review_approvals=0, build_evidence=NULL, finalize_* cleared, claim cleared) |
| `MergeCheckEntryWithdrawn` | entryId, reason | entry `withdrawn` (card already moved by the manager) |
| `MergeCheckBaseFailureReported` | projectId, repoId, branch, baseTree, suite, fixCardId | base result `reported=true` |
| `MergeCheckLanePaused` / `MergeCheckLaneResumed` (rev. 2) | projectId, repoId, branch, reason (`not_run`, `limit`), deskItemId | lane pause flag (a small `merge_check_lanes` row or a note on the entries; builder's choice) |

At landing, the existing `FinalizeRequested` event is appended per card (from `entry.request`), so the
`finalize_state='running'` projection and every later step (`applyFinalizeResult`, `CardFinalized`) stay as they are.

### 4.5 Server and runner modules

New `apps/server/src/commands/merge-check-queue.ts` (the queue and the state machine):
- `requestLanding(tx, card, action, opts)`: section 4.2.
- `advanceLane(ctx, tx, projectId, repoId, branch)`: under `pg_advisory_xact_lock(hashtext('merge-check:<repo>:<branch>'))`.
  Order of the checks: lane paused → wait. A batch `running` → wait. Entries `landing` → wait. Entries `green` →
  `dispatchLanding`. Else form the next batch from the `queued` entries (section 4.6) → `dispatchBatch`. Returns the
  workstations to deliver to (like `dispatchWaiting`).
- `advanceLanes(ctx)`: every lane with open entries (called at server start, from the delivery sweep, and after a
  workstation reconnects with the capability).
- `sweepMergeCheck(ctx)`: batches past their deadline or whose command expired unpicked → `not_run` (same rules as
  `sweepStalePostMergeRuns`), then `advanceLanes`. Added to `delivery/triggers.ts` next to `sweepStalePostMergeRuns`.
  Landings whose command failed or expired are sent again with the same payload (idempotent on the runner), never with a
  new chain.
- `onCardLeftFinalize(tx, cardId)`: called from the commands that move or cancel a card (manager move, cancel, stop-loss
  park): withdraws its open entry. If the entry is in a running batch, the server also sends `mergecheck.cancel`
  (rev. 2: the service has `DELETE /v1/jobs/:id`) and that batch's result is ignored when it arrives
  (`batch_discarded`: the others are requeued, their places unchanged).

New `apps/server/src/commands/merge-check-jobs.ts` (the server adapter, the only server file that knows the service
contract):
- `dispatchBatch(ctx, tx, lane, entries | 'base', tests)`: builds the `mergecheck.run` payload and sends it with
  `enqueueRunnerCommand(tx, ws, 'mergecheck.run', payload, expiresAt)`, appends `MergeCheckBatchDispatched`.
  (rev. 2) Payload: `{ job: Omit<MergeCheckJobInput, 'base'> & { base: { branch } } }`, i.e. `jobId` = batch id,
  `purpose: 'merge' | 'baseline'`, `projectId`, `projectKey`, `repo {id, name, remoteUrlNormalized}`,
  `merges: [{ ref: card.ref, branch: card.branch_name, commit: entry.card_sha }]` (empty for baseline),
  `tests: [{ suite }]` or, for a baseline job, `[{ suite, files }]` with the failing files only, `testServices`,
  `projectPath`, `jobMinutes` (unset: the service's own limit). The base **commit** is filled in by the runner.
  Deadline (rev. 2): before `started`, a queue allowance (the service runs one job at a time, shared with GWP-593
  requests and other lanes); after `started`, `started + service job limit` (from the progress message, default 120 min)
  `+ POST_MERGE_SLACK_MS`. Not `sum(timeoutMin)`.
- `applyMergeCheckResult(ctx, ws, commandId, payload, ok, result, error)`: wired in `runner-gateway/handlers.ts`
  next to `postmerge.run`. Ignores a result for a batch that is not `running` (a redelivered or late answer). Maps
  `tested.merges[].ref` and `conflict.ref` back to entries by `card_ref` within the batch.
- `applyMergeCheckProgress(...)`: `started` (+ base sha, job limit) moves the deadline, like `applyPostMergeRunProgress`.

New `apps/server/src/commands/merge-check-verdict.ts` (pure functions, unit-tested without a database):
- `judgeBatch(result, knownList, baseFailing, repoId)` → `{ verdict: 'green' | 'red' | 'unknown_base' | 'conflict' |
  'not_run' | 'limit', cardFailing, baseFailing }`. (rev. 2) Starts from `mergeCheckVerdict(result)` (shared):
  `conflict` → conflict; `status timed_out` or `reasonKind 'limit'` or any suite `timed_out` → `limit`; other
  `no_verdict` → `not_run`. For `failed`/`passed`: drop known environment-only failures (`knownFailureOf`), then the base
  failures of the tested base tree; red only if a failing test is left; a suite that `could_not_run` with nothing
  else left → `not_run` (never green).
- `nextBatch(queued, laneCap)` → the entries of the next batch (section 4.6).
- `laneCap(recentDurationsMs)` (rev. 2) → the batch size (section 4.6).
- `reworkNote(...)`: the text sent back to the builder (section 4.8).

New on the runner (rev. 2; GWP-591 left no runner command):
- `apps/runner/src/merge-check/command.ts`: handler of `mergecheck.run` and `mergecheck.cancel`, created in
  `runner.ts` with a `MergeCheckClient` on `mergeCheckSocket(root)`, registered like the `postmerge.run` handler.
  1. `GET /v1/jobs/:jobId`. Known → skip to 4 (a redelivered command must resubmit the **same** body, or the service
     answers `409`).
  2. Resolve the base: fetch origin's `<branch>` and read its tip (same helper as `fetchBase`/`baseSha` in
     `completion.ts`); not readable → result `not_run`/`checkout`. Add `base: { branch, commit }`.
  3. `POST /v1/jobs`. Socket missing or refused → result `not_run`/`unavailable` with the reason (the doctor already
     names the fix `merge-check-unit`).
  4. Long-poll `GET ?waitMs=25000`; on `running` send progress `mergecheck.progress {started, baseSha, jobLimitMin}`
     once; on `done` add `baseTree` (`git rev-parse <base>^{tree}` in the clone) and, for each failed suite with a
     `log`, the log read with `MergeCheckClient.log(jobId, name)` (new method), capped to `MERGE_CHECK_LOG_MAX` (e.g.
     200 kB, tail kept); then send the result. A runner restart while polling: the server's command is redelivered,
     step 1 finds the job and keeps polling.
  `mergecheck.cancel {jobId}` → `DELETE /v1/jobs/:id`.
- Announce `MERGE_CHECK_CAPABILITY` (`merge-check:1`) in `hello.capabilities` when the runner has this handler and the
  merge-check unit is configured (`mergeCheck` config block). Health that changes later is not re-announced: an
  unavailable service answers `not_run`/`unavailable`, which pauses the lane after 3 tries (4.6).
- Shared: `MergeCheckRunPayloadSchema`, `MergeCheckRunResultSchema` (= `MergeCheckResultSchema` +
  `baseTree` + `logs: [{suite, text}]`), `MergeCheckProgressSchema`, `MergeCheckLandPayloadSchema`/result, added to the
  runner command list in `packages/shared/src/protocol/runner.ts`; capability `merge-check-land:1` for `mergecheck.land`.

Changed:
- `finalize.ts`: `finalizeTail` and `resolveLargeMergeIn` call `requestLanding` instead of `queueExecute`; the
  `'checking'` state; `applyFinalizeResult` is unchanged for landings that are not from the queue. For a queue landing
  the result arrives as `mergecheck.land` (below) and is turned into one `applyFinalizeResult`-equivalent call per card.
  Extract the success branch of `applyFinalizeResult` (lines 1016–1163) into
  `finalizedEvents(tx, card, action, result, workstationId)` so both callers write identical events (CardFinalized,
  E2E suite card, worktree removal, post-merge queueing). GWP-594 later skips the post-merge run for suites the merge
  check ran.
- `ba-finalize.ts`: the `'checking'` message.
- `post-merge-bugs.ts`: `judgeSuite` / `postMergeBugContext` accept an optional `source: 'merge_check_base'` on the
  outcome, so the fix card reads "fails on <branch> at <base> **without** <card>" instead of "after the merge of", and
  `postMergeRange` skips the run lookup when the id is not a post-merge run. No change to the one-card-per-suite rule.
- `test-rework.ts`: extract the stop-loss + builder-affinity tail of `testReworkEvents` into `reworkTailEvents(ctx, tx,
  card)` and use it for `MergeCheckFailed` too.
- `packages/shared/src/cards/columns.ts` `isFinalizeWait` and `commands/cards.ts:453`: also `'checking'`.
- `runner-gateway/handlers.ts`: route `mergecheck.run` and `mergecheck.land` results, `mergecheck.progress`.
- A read query `mergeCheckQueueOf(db, projectId)` (place, state, started, duration, last verdict per entry and lane) in
  `apps/server/src/queries/merge-check.ts`, exposed as `GET /api/projects/:id/merge-check`. GWP-595 builds the board on
  it; this card adds only the query and its schema (a `MergeCheckQueueViewSchema` next to the existing view schemas in
  `packages/shared/src/runs/merge-check.ts`).

### 4.6 The algorithm

**Forming a batch.** Lane order is `position` (first come, first served). Take the first `queued` entry E. Its home
workstation W must announce `merge-check:1` (and `merge-check-land:1`); otherwise the entry waits with the note "no
merge-check service on W", and a single Desk item for DevOps is raised per lane (subject key
`merge_check_service:<project>:<ws>`). Nothing lands untested (D2). The batch is the longest run of consecutive `queued`
entries after E that have the same home workstation, up to `min(laneCap, E.batch_cap ?? laneCap)`. An entry of another
workstation ends the batch, so the order never changes.

**Batch size (rev. 2, D4 revised; owner note on GWP-591 D3 item 4).** `laneCap` is chosen from the measured duration of
the lane's recent jobs (median `duration_ms` of the last 5 `cards` batches that ran to `done`; none yet: the suites'
`sum(timeoutMin)` as the estimate):
- under 15 minutes → 4;
- 15 to 45 minutes → 6;
- over 45 minutes → 8 (`MERGE_CHECK_BATCH_MAX`, the service's own cap).

Long jobs make few runs an hour, so more cards are tested per run; a red batch costs about log2(n)+1 runs either way.
The thresholds are constants in `merge-check-verdict.ts` (a project setting can come later). GuildwiseHQ's measured
suites (runner 32, server 26, web 10 min on CI machines) put it at 6–8.

**Green** (`judgeBatch` → green, possibly with base failures): entries → `green` with the batch's `tested` result, then
`dispatchLanding` sends `mergecheck.land` (section 4.7) to W with the tested base sha and final tree. Base failures
are reported (below) and do not hold anything.

**Red, unknown base.** If a failing test is not known for the tested base tree, and that tree has no
`merge_check_base_results` row, send a `baseline` job first (purpose `baseline`, no merges, only the failing suites with
their failing test files in `tests[].files`; base commit = the batch's `tested.base`, rev. 2: the runner handler takes a
given base commit instead of origin's tip when the payload names one), then judge the batch again with its results. The
baseline job runs before anything else in the lane (the lane allows one job in flight).

**Base failures.** A test that fails on the candidate and also fails on the base tree is "not the card's fault". For
each such suite, once per base tree (`reported=false`), call `judgeSuite` with an outcome built from the base results
(`source: 'merge_check_base'`, `runId` = the batch id, `cardId` = the first card of the batch for the spawn): this opens
the fix card or comments on the open one; there is never a second open card for the same repository and suite. The
card(s) of the batch get a message "`<test>` also fails on <branch> without this card: not held for it; fix card
<REF>". When the fixed tree lands later, the base result of the new tree no longer lists it.

Where base results come from: after a green landing, the landed tip's tree is the tested tree, so its base failures are
stored for that tree at once (no extra run). A baseline job is only needed after a push from outside the queue, on the
first run of a lane, or when a test starts failing on its own (flaky or time-dependent).

**Red, card fault, batch of n > 1** (bisect): the first `ceil(n/2)` entries get `batch_cap = ceil(n/2)`, the rest get
`batch_cap = n - ceil(n/2)`; all go back to `queued` with their places (`MergeCheckEntryRequeued`, reason `split`).
`advanceLane` then tests the front half. A green front lands; the rest is tested again on the new tip.

**Red, card fault, batch of 1**: `MergeCheckFailed` for that card (back to Build, section 4.8). The working branch is
not touched; nothing of this card was pushed.

**Worked examples.**
- *A and B green alone, red together* (queue A, B): [A,B] red → cap 1 → [A] green → lands → [B] on base+A red → B goes
  back. Only A lands. If B was first in the queue, B lands and A goes back: the later card goes back.
- *Batch of four, one red (C)*: [A,B,C,D] red → [A,B] green → land → [C,D] red → [C] red → C back → [D] green → land.
  A, B, D land; only C goes back (5 runs).
- *Test fails on the base too*: [A,B,C,D] red only in a test that fails on the base → green with a base failure: all
  four land, one fix card opened or updated, every card says why.

**Merge conflict** (the service answers `status: 'conflict'`, `conflict {ref, files}`): the card with that ref takes the
existing finalize conflict route (`cardConflictAttemptEvents` / `rebaseConflictEvents`, as in `applyFinalizeResult`), so
a lean team card waits for DevOps to resolve and a classic card goes to Rework. Its entry is withdrawn. The other entries
go back to `queued` and are tested again without it. When the conflict is only with an earlier card of the batch, the
later card is the one that goes (the service stops at the first merge that conflicts, which is the later card).

**Not run** (service unavailable, checkout failed, `interrupted` after the service's 3 attempts, runner error, a
cancelled job, the server deadline passed): entries back to `queued` (`attempts + 1`, note with the reason). After 3
attempts the lane is paused (`MergeCheckLanePaused`) and a Desk item for DevOps is raised (reusing the post-merge
"could not run" notice pattern, subject `merge_check_not_run:<project>:<repo>:<branch>`). Answering it ("fixed")
resumes the lane. The cards are never landed untested and never sent back to the builder for an environment problem.

**Limit (rev. 2).** A job that ends `timed_out` / `reasonKind: 'limit'`, or a suite `timed_out` or `could_not_run` for
the memory limit, is never the card's fault and is never split (the suites, not the batch, are too big). The entries go
back to `queued` with the note "the merge-check limit (n min) is too small for these suites; not a fault of the card",
the lane is paused at once (retrying cannot help) and a Desk item is raised with two answers: "DevOps raised the limit:
test again" (resumes the lane) or "land the waiting cards without the merge check" (each card then lands with
`queueExecute` and the message "landed without a merge check: the limit was too small"). This keeps the queue from
stopping for ever (owner note on GWP-591 D3 item 2) while nothing lands untested without an owner answer.

**The working branch moved** (an outside push, or a push between the check and the landing): the landing command
refuses before touching the cards (`baseMoved`), or its push is refused as non-fast-forward. The entries go back to
`queued` with their places (`base_moved`, note "the working branch moved from X to Y; testing again"). This is the only
way the base can move under the queue; the queue's own landings are serialized per lane.

### 4.7 Landing the tested chain (runner, `apps/runner/src/git/completion.ts`) (rev. 2)

New command `mergecheck.land` (payload schema in `packages/shared`, capability `merge-check-land:1`). Payload:
`{ landingId, baseSha, tree, cards: [{ finalize: FinalizeExecutePayload, sha }] }` where `sha` is the tested card commit
(`tested.merges[i].commit`, equal to the entry's `card_sha`) and `tree` is `tested.tree`.

The service merged the **un-rebased** card commits with `git merge --no-ff` (ort) onto `tested.base`. The landing builds
the same composition:

1. Split `executeCompletion` into `prepareCard(input, mode)` (today's lines 155–301) and the merge. In mode `'queue'` the
   preparation does every check of today (clean worktree, `expectedSha`, recorded tip, local-only commits,
   `alreadyLanded`, intake ref) and the sign-off seal (`sealBranch`, messages only), but **no `rebaseOntoBase`**.
   The seal rewrites only commits that are not on the base, so their parents, the merge base and every tree stay as
   tested; the merge result is the same tree. Mode `'finalize'` (used by `finalize.execute`) is today's code unchanged.
2. **Before** touching any card, read origin's tip of the base (`localOnlyAtFinalize` → `baseRead`) and compare it with
   `baseSha`. Different → `{ ok: false, baseMoved: true, baseNow }` for every card; nothing is sealed, merged or pushed.
3. Prepare every card in order. A card that fails preparation (head moved, intake ref) → its own `FinalizeResult` as
   today; the chain stops there and nothing is pushed; the server sends that card down its existing route and requeues
   the others (`batch_discarded`).
4. `mergeChain`: in the private merge repository (`withMergeRepo`), `tip = baseSha`; for each card `mergeTrees(tip,
   sealedSha)`, `commitMerge` with parents `[tip, sealedSha]` and today's message and identity. A merge conflict here
   (it should not happen) is treated as a tree mismatch. After the last card, **compare the merge commit's tree with
   `tree`**. A difference → `{ treeMismatch: true }`, nothing pushed. (No per-step trees: the service returns only the
   final one, and only the final tip is ever pushed.)
5. One push of the last merge commit to `refs/heads/<base>` (fast-forward only). Refused as non-fast-forward →
   `baseMoved`. A protected branch → the existing `viaChange` per card (pull requests; the merge check has no further
   say, a person merges them).
6. `bringBack` and the local ref update as today. Answer: per card `{ cardId, ok, mergeCommit }`.
7. Idempotent: on redelivery, `alreadyLanded` per card reports the existing merge commits; nothing is pushed twice.

The service's pin `refs/merge-check/<jobId>` is not pushed (its commits carry the service's identity); it only keeps the
tested commit in the clone until the service prunes the job (14 days).

`finalize.execute` stays as it is for every landing outside the queue. A single-card queue landing uses
`mergecheck.land` with one card. The server handles the answer per card with `finalizedEvents` (section 4.5), then
`MergeCheckEntryLanded`, then stores the base results of the landed tree, then `advanceLane`.

A tree mismatch should not happen, because the landing now composes the candidate the way the service does (same base,
same commits, same order, `--no-ff`, ort). Possible causes are a difference in merge settings between the service's
checkout and the merge repository (rename limits, attributes). If it does happen, the entries are requeued once
(`tree_mismatch`); a second mismatch for the same entries raises a `finalizeFailed` Desk escalation and keeps them
queued.

### 4.8 What the card says

- Queued: "In the merge check queue of `<repo>`/`<branch>`, place n (k ahead). It lands when the check is green."
- Batch started: one message per card, "Merge check running with <refs> on <branch> at <base10>."
- Green and landed: the existing "Finalized (merge) at …" message, plus "Merge check green: <suites> on <tree10>
  (n passed, duration)" and any base-failure note.
- Red (`MergeCheckFailed`, message kind `evidence` like a failed test): "The merge check failed: <REF> goes back to Build
  as rework round r. Nothing was merged." Then per failing suite: the command, the failing tests (`failingTestLabel`, up
  to 50) with their assertion messages (up to 1,500 characters each), the masked output tail (`POST_MERGE_OUTPUT_TAIL`),
  the tested base and tree, the other cards in the batch when it was a combination ("green alone on X, red on top of
  <REF>"). (rev. 2) The full redacted log of each failed suite, sent by the runner handler, is attached to the card. The
  note ends with "Run these tests with the merge-check service before handing off (`aom test …`, GWP-593), not by asking
  the owner."
- Requeued: one short message with the reason (split, base moved, not run, limit).

### 4.9 Restart and double landing

- Every state change is an event with a projection; the queue is the projection. Nothing is held in memory.
- The server calls `advanceLanes` at start and in every delivery sweep. A batch `running` at restart either gets its
  answer later (runner commands are stored and redelivered; the runner handler finds the job in the service by its id
  and keeps polling; the service re-runs an interrupted job and never reports a half run as green) or passes its
  deadline and is requeued as `not_run`.
- Results are applied only to a batch in `running` and to entries in `landing`, under the lane lock: a second answer is
  ignored.
- Landing: only one landing per lane is in flight, and it is never replaced by a different chain while it is open. It is
  resent with the same payload; the runner's `alreadyLanded` makes a resend report the existing merge. The push is
  fast-forward only, so a second push of the same chain is a no-op and a different one is refused.
- `CardFinalized` is written only for a card whose `finalize_state` is `'running'` (existing guard in
  `applyFinalizeResult`), so a card cannot be finalized twice.

## 5. How each acceptance criterion is met

| Acceptance criterion | Design | Test (section 7) |
|---|---|---|
| A card in the finalize flow enters the queue before the last finalize step and does not land until green | `requestLanding` replaces both `queueExecute` call sites; landing only from `green` entries (4.2, 4.6) | (a), finalize regressions |
| A red card never reaches the working branch; it goes back with failing tests and the log | red → `MergeCheckFailed`, no landing command; the service has no way to push; note and attached log 4.8 | (b) |
| The landed commit is exactly the tested result; a moved branch is tested again | `mergecheck.land` checks the base before touching the cards, composes like the service (no rebase), checks the final tree before the single fast-forward push; `baseMoved` → requeue (4.7) | (a), (e), runner tests |
| Two cards green alone, red together do not both land | bisect: the later card goes back (4.6 example 1) | (c) |
| One red card in a batch of four does not stop the other three | bisect of the front half; green fronts land (4.6 example 2) | (d) |
| A test that also fails without the card is reported, one fix card opened or updated, card not held | base results per tree, baseline job only when unknown, `judgeSuite` once per base tree (4.6) | (f) |
| A stopped server or service resumes without losing or double-landing | projections, `advanceLanes` at start and in the sweep, runner handler re-attaches to the job by id, idempotent landing, fast-forward push (4.9) | (g) |

## 6. Owner decisions (for the approval of this design)

- **D1. Land a green batch in one push** (recommended), or card by card (simpler runner change, but the working branch
  briefly holds untested combinations, and keeps one if the landing stops half-way).
- **D2. No merge-check service available while the check is on: hold the cards** with a Desk item for DevOps
  (recommended; "never land an untested tree"), or land without the check and say so on the card. The owner can still
  switch the check off per project (GWP-594). (rev. 2) For a job that ends on a limit, the Desk item also offers "land the
  waiting cards without the merge check", so the queue never stops for ever (4.6 "Limit").
- **D3. Pull requests are not queued** (recommended for this card): a PR is merged by a person on the forge, after this
  system lets go of it. Testing PR cards could be added later without holding them.
- **D4 (rev. 2). Batch size from the measured job time**: 4 under 15 minutes, 6 up to 45 minutes, 8 above (the
  service's maximum), cut in half on red. Replaces the fixed 4, following the owner's note on GWP-591 D3.
- **D5 (rev. 2). A queue landing does not rebase the card branch**: it merges the tested card commits as the service
  did. History then shows the card's commits on their original base with a `--no-ff` merge (as GitHub's merge queue
  does), instead of rebased commits. Required so that exactly the tested tree lands.

## 7. Test plan for the builder

Server tests with a fake merge-check service (a fake runner connection that answers `mergecheck.run` and
`mergecheck.land` from a table of "which card set fails which test on which base"), in
`apps/server/test/merge-check-queue.test.ts`, plus pure tests of `merge-check-verdict.ts`:
- (a) one green card: lands with `mergecheck.land` carrying the tested base and tree; `CardFinalized` with the merge
  commit; entry `landed`.
- (b) one red card: `MergeCheckFailed`, card in Build, rework round +1, message has the failing tests, output tail and
  attached log; no `mergecheck.land` sent; builder affinity; stop-loss counted.
- (c) A and B green alone, red together: A lands, B back to Build; and the reverse order.
- (d) four cards, C red: A, B, D land, C back, 5 jobs in total, order kept.
- (e) base moved: the landing answers `baseMoved` → entries requeued in the same places, tested again, then land.
- (f) a test fails on the base: baseline job sent once (purpose `baseline`, failing files only), all cards land, one
  fix card opened; a second batch on the same base tree does not comment again; a later base tree with the same failure
  comments on the same fix card (one open card).
- (g) restart: rebuild the projections with a running batch and a landing in flight; `advanceLanes` sends nothing new;
  a redelivered batch result and a redelivered landing result change nothing; a batch past its deadline is requeued;
  nothing lands twice.
- Also: conflict in the second card of a batch (`conflict.ref` mapped to the entry); a card withdrawn by the manager
  during its batch (`mergecheck.cancel` sent); no capable workstation (Desk item, nothing lands); a job ending on a
  limit (lane paused, nobody sent back, both Desk answers); `could_not_run` / `interrupted` (requeued, paused after 3);
  merge check off or no confirmed suites (lands as today); entries of two workstations interleaved (separate batches,
  order kept); `laneCap` thresholds.

Runner tests (real git in temp repositories, fake service on a temp socket or an injected client):
- `apps/runner/test/merge-check-command.test.ts`: unknown job → base resolved from origin and submitted; known job
  (redelivery) → not resubmitted, polled; unavailable socket → `not_run`/`unavailable`; progress `started` sent once;
  logs of failed suites attached and capped; `baseTree` added; cancel → `DELETE`.
- `apps/runner/test/merge-check-land.test.ts`: the tree of `mergeOnto` (GWP-591) on two un-rebased cards equals the tree
  `mergecheck.land` produces with sign-off sealing on; chain of two lands in one push; base moved before preparation →
  nothing rewritten; tree mismatch → nothing pushed; non-fast-forward push → `baseMoved`; redelivered command → same
  merge commits; `finalize.execute` still rebases (unchanged).

Existing finalize tests must pass unchanged: finalize-naming, agent-gates, verdict-head-missing, owner-approval-switches,
pr-branch-prefix, the post-merge suites/bugs tests and the GWP-591 merge-check tests. Projects in those tests either
have no confirmed unit suites or set `merge_check_enabled=false`, so they keep landing directly; the builder checks every
caller of `finalizeTail`, `resolveLargeMergeIn` and `executeCompletion`. The end-to-end run on a devbox with two real
cards is for the tester.

## 8. Assumptions about GWP-591 (checked after it landed; see section 0)

- **A1** partly held: one service per workstation, only that clone's branches; the capability announcement and the
  runner command are built in this card.
- **A2** did not hold: no runner command; job and result shapes as in section 0. The runner handler (4.5) and the server
  adapter `merge-check-jobs.ts` carry the difference.
- **A3** did not hold: the service merges un-rebased card commits and returns only the final tree. The queue landing
  drops the rebase and checks the final tree (4.7, D5).
- **A4** held. The runner handler re-attaches to a job by id instead of resubmitting a different body.
- **A5** partly held: the result names the log; the runner handler reads and sends it.
- **A6** held; `mergeCheckVerdict` is reused, `timed_out`/`limit` are never card faults.

## 9. Risks

- **Runner refactor of `executeCompletion`** (the landing path every merge uses). Keep `finalize.execute` unchanged and
  build `mergecheck.land` from the extracted pieces (mode `'queue'` without the rebase); cover with the runner tests.
- **No rebase at queue landing** (rev. 2): card commits keep their original base in history; `sealBranch` must work on a
  branch that is not on top of the base (it lists `base..branch`; check it with a moved base). Card worktrees are not
  rebased, so the recorded tip after sealing is recorded as today (`recordTip ... 'rebased'` when commits were
  rewritten).
- **Tree mismatch from merge settings**: the service merges with `git merge` in a fresh checkout, the landing with
  `mergeTrees` (`git merge-tree --write-tree`, also ort) in the merge repository. Both use defaults; the runner test above
  compares them on real repositories.
- **Throughput**: one job at a time per service, shared with GWP-593 requests and every lane on that workstation; jobs of
  up to 120 minutes. Batching up to 8 offsets it; the server deadline counts queue time separately (4.5).
- **Flaky tests** can send a card back wrongly: a test failing alone on the card triggers the baseline job, and a flaky
  test passes there. A later card may add one confirm re-run of the failing test files before sending a card back.
- **Overlap with GWP-594** (same files: `finalize.ts`, `post-merge-suites.ts`): this card adds `merge_check_enabled`
  (default true) and the queue; GWP-594 adds the owner switch, the warning, the first run on the working branch alone
  before switching on (purpose `baseline`), and skips post-merge suites that the merge check ran. GWP-595 builds the
  board on `GET /api/projects/:id/merge-check`. GWP-593 shares the runner handler (`purpose: 'request'`).

## 10. Out of scope

The service and the box (GWP-591, landed), agents asking for named tests (GWP-593), the project switch, the first
baseline run and the post-merge dedupe (GWP-594), the board display (GWP-595), testing pull-request cards (D3), flaky-test
confirmation runs.
