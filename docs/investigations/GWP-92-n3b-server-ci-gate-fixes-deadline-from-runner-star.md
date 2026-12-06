# N3b. Server CI gate fixes: deadline from runner start, settle manual check, effectiveGates for ciManual, newest run per commit

Design for four server fixes in `apps/server/src/delivery/`. The first one also needs a small runner and shared-protocol change. This card does not change what CI may access or which environments are gated.

## The question

1. **#34.4 Deadline.** `requestCiRun` sets `deadline_at` when the server queues the run, so time spent waiting in the runner's own CI queue (`maxConcurrentCiRuns`) uses up the deadline. How do we count from when the runner actually starts the run, while a run that never starts still ends?
2. **#38.1 Settle race.** A run that finishes between `requestEnvCi` and the `CiManualCheckRequested` append must not leave the check open. An open check makes **Run CI now** answer "already running" forever.
3. **#38.2 ciManual.** `buildStatus` decides which environments "require CI" from the recipe's own gate or preset only. An environment that needs CI only through an organization gate binding gets no Run CI now or fix-card actions, even though `requestEnvCi` would accept it.
4. **#38.3 Newest run per commit.** `holdFailureFacts` lists a repository when *any* older run on that commit failed, even if the newest run passed.

## Findings

### 1. Deadline (#34.4)

- `ci-runs.ts:224-229`: `deadlineAt = now + Σ job timeouts + CI_RUN_SLACK_MS (10 min) + CI_RUN_DELIVERY_MS (60 min)`. It goes out in `CiRunRequested.deadlineAt` and is projected into `ci_runs.deadline_at` (NOT NULL, `projections/delivery.ts:561`).
- `sweepStaleCiRuns` (`ci-runs.ts:395`) closes every `running` run with `deadline_at < now` as `error`. The message is "never picked it up" while the command is still `pending`, otherwise "no answer from X in time".
- On the runner, `CiExecutor.run` (`apps/runner/src/ci/executor.ts:88`) puts the run in its own queue (`queued()`, `maxConcurrent`). `execute()` runs once a slot is free. `started.json` is written only after checkout (line 209) and is used only for restart detection. **Nothing tells the server that a run left the queue.** The command goes `pending → sent` on delivery, and `sent` does not mean started.
- There is already a precedent for this. `deploy.exec` sends `deploy.progress { runId, phase: 'started' }` (`apps/runner/src/delivery/exec.ts:320`). It is best effort and not acked (`DeployProgressSchema`, `packages/shared/src/protocol/runner.ts:2427`). The server turns it into `DeployRunStarted` (`applyDeployProgress`, `delivery/runs.ts:1412`; gateway case `handlers.ts:579`).
- An older server logs and drops a runner message type it does not know (`gateway.ts:113-123`); it does not close the connection. A new runner talking to an old server is therefore harmless.
- Event `created_at` comes from the app clock (`pg-event-store.ts:108`), so tests can drive this with `clock.advance`.

### 2. Settle race (#38.1)

- The basic race is **already fixed**: commit 84f7dfd3 added `settleOne(ctx, projectId, res.checkId)` after the transaction in `runEnvCiNow` (`ci-manual.ts:167`), and the test "settles the check when its run finishes before the check is recorded…" (`ci-manual.test.ts:274`) reproduces it. Ordering argument: the check row is committed by the append, `settleOne` then reads the runs. If the run finished earlier, `settleOne` settles it. If the run finishes later, its `onCiRunFinished → settleManualChecks` sees the check row. Either way it settles.
- Gaps that remain:
  - **(a) The post-append settle is not guarded.** If `settleOne` throws (append lock timeout, a DB blip), the request fails with 500 even though the check was recorded. The check then stays open.
  - **(b) Nothing settles a check later.** If the process dies between the append and `settleOne`, or `onCiRunFinished` fails (`finishRun` only logs, `ci-runs.ts:342`), no code ever settles the check again. The minute sweep `sweepCiHolds` (`triggers.ts:117`) only calls `reconcileCiHolds`, never `settleManualChecks`. It also only visits projects with a `waiting_ci` hold or an open `ci_blocked` Desk item, so a manual check on an environment with no hold is never visited.
  - **(c) Run CI now trusts the open row.** It returns `alreadyRunning: true` for any unsettled check (`ci-manual.ts:83-96`) without checking whether its runs are still running.

### 3. ciManual (#38.2)

- `environments.ts:830-835` builds `ciEnvs` from `views[].gate` (the recipe's own gate, or a preset name looked up in a local `presets` map) and calls `gateRequiresCi`. Org `gate_bindings` are ignored.
- `requestEnvCi` (`ci-gate.ts:538`) decides through `resolveEnvDeployTarget → effectiveGates(...)` (`runs.ts:1271`) plus `gatesRequireCi`. So the API already accepts Run CI now for a binding-gated environment; only the status read model hides the actions.
- The web client shows Run CI now and the fix card from `status.ciManual` (`EnvironmentCard.tsx:482`, `CiHoldBanner.tsx`), so a non-null `ciManual` is enough. No web change is needed.
- `effectiveGates(db, { orgId, projectId, env: { gate }, production, repoId })` (`gate.ts:35`) already resolves the recipe gate (including preset names) and adds the bindings. It replaces the hand-rolled lookup completely.

### 4. Newest run per commit (#38.3)

- `newestFailingRun` (`ci-manual.ts:201`) filters `status IN ('failed','error')` before `ORDER BY requested_at DESC LIMIT 1`, so it finds an older failure behind a newer pass.
- `failureRepo` already returns `null` for a run that is not failed or errored, so the fix is to pick the newest run of any status and let `failureRepo` judge it. No other query in `apps/server/src` has this pattern.

## Options considered (deadline)

| Option | How "started" reaches the server | Old runners | Verdict |
|---|---|---|---|
| A. Count from the command's `sent_at` | Already stored | Same | **No.** `sent` happens before the runner queue, so it is the same bug. |
| B. Runner reports start; server keeps the old deadline as the only deadline and stores `started_at` for display only | New message | Same | **No.** It does not fix the queue wait. |
| C. Runner reports start; `deadline_at` always means *the current deadline*: a generous queue deadline at request, replaced by `start + run budget` when the start report arrives | New `ci.progress` message → `CiRunStarted` event | Only runners that announce the new capability get the generous queue deadline; others keep today's deadline | **Recommended.** |
| D. Two columns (`queue_deadline_at`, `run_deadline_at`) and a sweep with two rules | New message | Same | Works, but the sweep and every reader need both. C keeps one column and the sweep's rule stays `deadline_at < now`. |

Option C keeps `sweepStaleCiRuns` judging "the same way" by construction (it still reads only `deadline_at`). It also needs no NOT NULL change and keeps old rows valid.

## Recommendation and design

### 1. Deadline from runner start (#34.4)

**Shared (`packages/shared`)**

- `delivery/ci-run.ts`: add `export const CI_RUN_STARTED_CAPABILITY = 'ci-run-started:1';` (this runner reports when a CI run leaves its queue).
- `protocol/runner.ts`: add a new message next to `DeployProgressSchema` and include it in `RunnerToServerSchema`:
  ```ts
  /** A CI run left the runner's CI queue and starts now. Best effort and not acked: the result is the durable answer. */
  export const CiProgressSchema = msg('ci.progress', { runId: z.uuid(), phase: z.enum(['started']) });
  ```
  The `phase` enum leaves room for later stages without a new message type.
- `events/delivery.ts`:
  - `CiRunRequested` gets `runBudgetMs: z.number().int().nonnegative().nullable().default(null)`. Old events replay as null.
  - New event:
    ```ts
    defineEvent('CiRunStarted', z.object({
      runId: Id, orgId: Id, projectId: Id, workstationId: Id,
      /** started + the run's own budget; null: an old run without a budget keeps its deadline */
      deadlineAt: z.string().nullable().default(null),
    })),
    ```

**Migration** (next free number, e.g. `apps/server/migrations/3035_ci_run_started.sql`; check that no other branch took it):

```sql
-- When the workstation started the run (left its CI queue), and the run's own time budget (jobs + start-up).
-- Both nullable: older rows and runs on older runners keep their deadline as it was.
ALTER TABLE ci_runs ADD COLUMN IF NOT EXISTS started_at timestamptz;
ALTER TABLE ci_runs ADD COLUMN IF NOT EXISTS run_budget_ms integer;
```

**Projection** (`projections/delivery.ts`):

- `CiRunRequested`: also insert `run_budget_ms = p.runBudgetMs`.
- New `CiRunStarted`:
  ```sql
  UPDATE ci_runs SET started_at=$2, deadline_at=COALESCE($3::timestamptz, deadline_at)
   WHERE id=$1 AND status='running' AND started_at IS NULL
  ```
  with `[p.runId, e.createdAt, p.deadlineAt]`.

**Server, `ci-runs.ts`**

- Constants. Keep `CI_RUN_DELIVERY_MS` (1 h, the command expiry) and `CI_RUN_SLACK_MS`. Add `export const CI_RUN_QUEUE_MS = 6 * 60 * 60 * 1000;`, the time a run may wait in the runner's CI queue (ten automatic runs at two at a time with 30-minute jobs fit comfortably).
- `requestCiRun`:
  ```ts
  const runBudgetMs = jobsMs + CI_RUN_SLACK_MS;
  const reportsStart = await workstationHas(tx, ws, CI_RUN_STARTED_CAPABILITY); // one SELECT on workstation_capabilities
  // a runner that reports its start: a generous queue deadline, replaced by start + budget when it starts.
  // An older runner: today's deadline (it never reports a start).
  const deadlineAt = new Date(now.getTime() + CI_RUN_DELIVERY_MS + runBudgetMs + (reportsStart ? CI_RUN_QUEUE_MS : 0));
  ```
  Put `runBudgetMs` in the `CiRunRequested` payload. The queue deadline is always at least today's deadline, so a run whose start report is lost is never closed earlier than it is today.
- New `applyCiRunProgress(ctx, workstationId, msg)`, modelled on `applyDeployProgress`:
  - ignore anything other than `phase === 'started'`;
  - `SELECT id, org_id, project_id, run_budget_ms FROM ci_runs WHERE id=$1 AND status='running' AND workstation_id=$2 AND started_at IS NULL`, and return if no row;
  - `deadlineAt = run_budget_ms == null ? null : new Date(ctx.clock.now().getTime() + run_budget_ms).toISOString()`. Use the server clock, never a runner timestamp (clock skew).
  - append `CiRunStarted` with `runnerActor(workstationId)`.
- `sweepStaleCiRuns`:
  - Rule: `WHERE r.status='running' AND (r.deadline_at < $1 OR (r.started_at IS NULL AND c.status='pending' AND c.expires_at < $1))`.
  - The second clause keeps today's behaviour for a workstation that never picks the command up (offline): the run is closed when its command expires after 1 h, instead of waiting for the 7 h+ queue deadline.
  - Messages:
    - command still `pending`: "`<computer>` never picked it up" (as today);
    - picked up but `started_at IS NULL`: "`<computer>` did not start it in time (it waited in its CI queue)";
    - started: "no answer from `<computer>` in time" (as today).
- Gateway, `runner-gateway/handlers.ts`: add `case 'ci.progress': await applyCiRunProgress(this.ctx, conn.workstationId, msg); return;` next to `deploy.progress`.

**Runner**

- `apps/runner/src/ci/executor.ts`:
  - New optional dependency `send?(type: 'ci.progress', payload: { runId: string; phase: 'started' }): void`.
  - Call it **at the top of `execute()`**, the moment the run takes a queue slot and before the sandbox check, vault read and checkout. Start-up and checkout are covered by `CI_RUN_SLACK_MS`, which is part of the run budget. Leave `started.json` where it is (it means "jobs may have run").
  - Keep a `private readonly started = new Set<string>()`: add the id in `execute()` and delete it in the `finally` of `run()`.
  - In `run()`, when `prior` exists (a redelivery after a reconnect) and `started.has(p.runId)`, send the start report again. A report lost with the old connection is then repaired.
- `apps/runner/src/runner.ts`:
  - `createCiExecutor` passes `send: (type, payload) => void this.client.send(type as never, payload as never)`, like the other executors.
  - Announce `CI_RUN_STARTED_CAPABILITY` together with `CI_RUN_CAPABILITY` (Linux only, line ~2620).
- **Overlap with GWP-91** (runner CI hygiene, in design at the same time): it also edits `createCiExecutor` and possibly `executor.ts`. The edits here are a few lines (one dependency, one call, one Set) and merge easily; no dependency is needed. Whoever merges second resolves a small conflict.

### 2. Settle the manual check (#38.1)

In `ci-manual.ts`:

- **Guard the post-append settle:** `await settleOne(ctx, projectId, res.checkId).catch((err) => ctx.log.warn({ err, projectId }, 'settling a manual CI check failed'));`. The check was recorded, so the press still answers 202, and the sweep (below) settles it later.
- **Repair an open check on the next press:** in the transaction, when `open` is found, first check whether it can settle now:
  ```ts
  if (open) {
    await settleOne(ctx, projectId, open.check_id); // own connection; no-op while a target run is running
    const still = await one(tx, 'SELECT 1 FROM ci_manual_checks WHERE check_id=$1 AND settled_at IS NULL', [open.check_id]);
    if (still) return { checkId: open.check_id, alreadyRunning: true, ... };   // as today
    // settled now: fall through and start a fresh check
  }
  ```
  This is safe against deadlock. Only `runEnvCiNow` takes `manualLock`. `settleOne` takes the append lock and a row lock on the check, which this transaction has only read. `requestEnvCi` already appends on its own connections while `manualLock` is held, so this follows an existing pattern.
- **Minute re-check:** new export
  ```ts
  /** Safety pass: settles manual checks whose runs all finished but that were not settled (a missed hook, a crash). */
  export async function sweepManualChecks(ctx: Ctx): Promise<number>
  ```
  - It selects only the checks that can settle now:
    ```sql
    SELECT c.project_id, c.check_id FROM ci_manual_checks c
     WHERE c.settled_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c.targets) t
                         LEFT JOIN ci_runs r ON r.id = (t->>'ciRunId')::uuid
                        WHERE r.id IS NULL OR r.status = 'running')
    ```
  - It calls `settleOne` for each row, catching and logging per check.
  - The query is a no-op in the normal case, so no per-project throttle is needed.
  - Call it from `deliveryPass` (`triggers.ts`) right after `sweepCiHolds`, with the same `.catch(log.warn)`.
  - Runs that never finish are already closed by `sweepStaleCiRuns`, whose `finishRun → onCiRunFinished` settles the check. The new sweep covers missed hooks.
- `settleOne` stays private. Export it only if the builder prefers to test it directly.

### 3. ciManual from effectiveGates (#38.2)

In `environments.ts` `buildStatus`, replace lines 830-834:

```ts
const rec = (recipe?.approved_parsed ?? recipe?.parsed ?? null) as Recipe | null; // as resolveEnvDeployTarget
const ciEnvs: string[] = [];
for (const n of names) {
  const renv = rec?.environments.find((e) => e.name === n);
  if (!renv) continue; // a draft-only environment cannot run CI (requestEnvCi would answer unknown_env)
  const t = renv.targets.map((x) => targets.find((r) => lc(r.name) === lc(x))).find((r) => !!r);
  const repo = await envRepo(ctx.pool, projectId, renv.repo);
  const { gates } = await effectiveGates(ctx.pool, {
    orgId: project.org_id, projectId, env: renv, production: !!t?.production, repoId: repo?.id ?? null,
  });
  if (gatesRequireCi(gates)) ciEnvs.push(n);
}
```

- Import `effectiveGates` from `./gate.ts` and `gatesRequireCi` from `./ci-gate.ts`. Use `effectiveGates` as it is.
- This reads the same gates `requestEnvCi` checks, so the status and the API cannot disagree.
- `gateRequiresCi` may become unused in this file; drop the import if so.
- The `presets` map stays, because `describeGate` still uses it.
- Cost: one presets query and one bindings query per environment, which is fine for the handful of environments a project has. Hoisting `loadPresets` is optional and needs a second signature, so leave it.
- Out of scope: the **Rules** text (`describeGate`) still shows only the recipe's own gate. Bindings are not listed there today, and this card does not change that.

### 4. Newest run per commit (#38.3)

In `ci-manual.ts`, replace `newestFailingRun` with:

```ts
/** The newest run of (repository, commit) for the current approved CI checks, whatever its status. */
function newestRunOnCommit(db: Queryable, projectId: string, repoName: string, commit: string) {
  return one(db,
    `SELECT r.* FROM ci_runs r JOIN ci_definitions d ON d.project_id = r.project_id AND d.path = r.path
      WHERE r.project_id=$1 AND r.path=$2 AND r.commit=$3 AND r.definition_sha256 = d.approved_sha256
      ORDER BY r.requested_at DESC, r.id DESC LIMIT 1`,
    [projectId, ciFilePath(repoName), commit]);
}
```

- `holdFailureFacts` calls it, and `failureRepo` already returns null unless the run is `failed` or `error`. A newest run that is `running` is not listed either, so `createCiFixCard` keeps answering `ci_running` ("CI is running again…") when nothing failing is left. That matches the existing wording.
- Export `holdFailureFacts`, with a one-line comment that it is exported for tests, so the unit test can call it directly on seeded rows.

## Data model and API summary

- `ci_runs`: two new nullable columns, `started_at` and `run_budget_ms`. `deadline_at` is unchanged in type but now means "the current deadline" (queue deadline, then start + budget).
- Events: `CiRunRequested.runBudgetMs` (optional, defaults to null), new `CiRunStarted`. Both replay from events (the table is a projection).
- Runner → server: new `ci.progress { runId, phase: 'started' }`, not acked. Capability `ci-run-started:1`.
- No HTTP API change. `EnvironmentStatusDto.ciManual` is unchanged in shape and is now set for binding-gated environments.

## Risks

- **A lost start report.** The run falls back to its queue deadline, which is always at least today's deadline, so it is never closed early.
- **A runner that announces the capability but is old enough not to send the report.** This cannot happen: the capability and the report ship together.
- **A slow sweep for offline machines.** The never-picked-up rule (pending command past its expiry) keeps today's 1 h close.
- **Deadlock in the open-check repair.** Covered above: there is no lock-order inversion with the existing locks.
- **Migration number collision** with another branch: the builder takes the next free number when merging.
- **GWP-91 conflict** in `runner.ts` / `executor.ts`: small and textual.

## Acceptance criteria → design → tests

| AC | Design | Unit test (where) |
|---|---|---|
| A run that waited in the runner queue longer than the deadline but ran within the deadline after starting is not timed out; one that exceeds the deadline after starting is | §1: queue deadline, `CiRunStarted` moves `deadline_at` to start + budget; sweep reads `deadline_at` | `apps/server/test/ci-runs.test.ts`: give the workstation `ci-run-started:1`, `ask()`, mark the command `sent`; `clock.advance(DELIVERY + budget + 1 min)` (past the old deadline) → `sweepStaleCiRuns` leaves it `running`. Then `applyCiRunProgress` (or the fake runner `r.send('ci.progress', …)`) → `started_at` set; advance `budget - 1 min` → still running; advance 2 min → `error` "no answer … in time". Plus: a workstation **without** the capability keeps today's deadline; a never-picked-up command closes after its expiry with "never picked it up". Runner: `apps/runner/test/ci-executor.test.ts`: with `maxConcurrent: 1`, the second run's `ci.progress started` is sent only after the first finishes. |
| The race (run finishes between request and append) is settled, and a second Run CI now does not answer "already running" | §2: guarded settle, open-check repair, `sweepManualChecks` | `apps/server/test/ci-manual.test.ts`: the existing race test stays. New test: the run finishes before the append **and** the first `CiManualCheckSettled` append throws (spy on `store.append`). The press still answers 202 with the check unsettled; the next press settles it and starts fresh (`alreadyRunning: false`, `state: 'started'`). New test: an unsettled check with finished runs is settled by `sweepManualChecks` (or `deliveryPass`). |
| An environment whose CI requirement comes only from a gate_binding preset has `ciManual` with Run CI now and fix-card actions | §3 | New file `apps/server/test/ci-manual-binding.test.ts` (own `deliveryWorld`, so an org-wide `*` binding does not leak into `ci-manual.test.ts`): recipe env `gate: none`, `PUT /api/delivery/presets` `{ name: 'ci_required', gate: { requires: [{ checksPassed: 'ci', sameCommit: true }] } }`, `PUT /api/delivery/bindings` `{ projectId, envMatch: '*', preset: 'ci_required' }`; status → `ciManual` `{ requiresCi: true, canRunCi: true }`; `POST …/ci/run` → 202; a failed run on a held deploy → `POST …/ci/fix-card` → 201. Before the binding, `ciManual` is null. |
| holdFailureFacts omits a repository whose newest run on the commit passed after an older failed run, and still lists one whose newest run failed | §4 | `ci-manual.test.ts` (or the binding file): a hold whose `ci.repos` names two repositories (seed `deploy_runs.ci` and `ci_runs` rows by SQL, as `ci-runs.test.ts:287` already does); repository A has failed, then passed (newer `requested_at`); repository B has passed, then failed. `holdFailureFacts` lists B only. |
| Existing server CI tests pass | — | Run `ci-gate`, `ci-hold`, `ci-runs`, `ci-manual`, `ci-streak`, `environments`, `deploy-run` and the runner `ci-executor` tests. |

## Docs

- `docs/RUNNER.md`, "CI runs": add a bullet. Suggested wording: "The runner reports `ci.progress started` when a run leaves its CI queue (`ci-run-started:1`). The server's deadline for the run counts from then: the jobs' own limits plus 10 minutes. A run may wait up to 6 hours in the queue (plus the 1 hour the command waits to be picked up) before it is closed as not started. An older runner without the report keeps the deadline counted from the request." Also mention that crash leftovers are GWP-91's.
- `apps/web/src/help/articles/phases.md`, "Run CI now and the fix card":
  - first bullet: "on the card of an environment that waits for CI (through its own rules or an organization rule)";
  - optional sentence: a run waiting for a free CI slot on the computer is not counted against its time limit.
  - The manual-check behaviour users see does not otherwise change.

## Out of scope

- Runner `sweepCiServices`, secret-hold dedupe and job password unregistering (GWP-91).
- Showing "waiting in queue" separately in the UI (`started_at` makes this possible later).
- Listing binding rules under **Rules**.
