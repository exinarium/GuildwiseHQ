# GWP-187: Post-merge full unit run (trigger, coalesce, run, record, setting, page)

Scope: requirements 1, 2, 3, 7 and 9 of GWP-169. Bug cards, Desk items and known environment failures are GWP-188; image
builds are GWP-189. Both build on the run path and the outcome hook designed here.

## 1. Question

After every finalize that merges a card into its base branch, how do we run every confirmed unit suite of that repository
in full on the merged head (coalesced per repository and branch, low priority, never blocking), record the results per
suite in `test_suite_results`, show the latest result per repository on the project page, and put it behind a new
project setting? And how do we change the handoff wording "the full suite runs in Test"?

## 2. Findings (current code)

| Area | What exists | Consequence |
| --- | --- | --- |
| Merge hook | `applyFinalizeResult` (`apps/server/src/commands/finalize.ts:848`). The success branch (`ok && result?.ok`, line 869) appends `CardFinalized`, then the `full_suite_after_finalize` block (962-997) spawns the E2E regression card. `action` is the effective action (a protected branch turns `merge` into `pr`). | The new trigger goes beside that block, only for `action === 'merge'`. The E2E block stays as it is. |
| Unit suites | `unitSuites(settings, repoId)` (`packages/shared/src/runs/integration.ts:143`) returns the confirmed unit suites of one repository. `IntegrationSuite` has `cmd`, `handoffCmd?`, `timeoutMin` (1-120), `cwd`, `junit?`, `exclusive?`. | The post-merge run uses `cmd` and `timeoutMin` only. |
| Handoff runs | `runHandoffChecks` (`apps/runner/src/checks/run.ts:547`) always goes through `handoffUnitRuns` + `narrowUnitRun` (handoffCmd, related selection, `UNIT_HANDOFF_TIMEOUT_MIN`) and needs a shift. | **Do not reuse `runHandoffChecks` for the post-merge run.** Reuse its pieces: `capture`, `judgeUnit`, `environmentProblem`, `countsText`/`unitCounts`, `failingTestFiles`, `failureSeen`. |
| Whole-suite runs | `RegressionUnits` (`checks/regression-units.ts`) runs each suite whole with `suite.cmd` and `suite.timeoutMin`, but it lives inside a tester shift (`supervisor.startRegressionUnits`, line 5374) and reports through the shift RPC `test.suite`. | Same idea, but a post-merge run has no shift, no agent and no worktree. |
| Shift-less runner job | `ci.run` (`apps/server/src/delivery/ci-runs.ts`, runner `apps/runner/src/ci/executor.ts`): a server table, an event per state change, a runner command answered when the run ends, idempotent per run id (in-flight map + `result.json`), its own runner queue, `ci.progress started` moving the server deadline, `sweepStaleCiRuns` in the periodic tick (`delivery/triggers.ts:226`), and `detachedCheckout` (`delivery/checkout.ts`) for one commit (with `commit: null` it resolves `origin/<branch>`). | **This is the model for the post-merge run.** |
| Dependencies | `prepareWorktree` (`toolchain/prepare-worktree.ts:142`) installs the project's dependencies offline in the run-step sandbox (used by `supervisor.prepareNewWorktree`, line 3204). | A fresh detached checkout needs it before the suites run. |
| Sandbox launch | `RunsManager.checkLaunch` (`runs/manager.ts:1432`) takes `services`, `runId` (sets `AOM_TEST_RUN_ID`), `testRoot`, `network`. The handoff unit launch (supervisor 5222-5233) uses `network:'none'`, `minimalHostEnv`, `services: allowedServices(decideCheckServices(...))`, `runId: checkRunId(shiftId, head)`, `testRoot: true`. | Same launch for the post-merge run. `decideCheckServices` only allows a builder's card shift, so a post-merge variant is needed (section 4.3). |
| Run id | `checkRunId(shiftId, sha)` (`checks/units.ts:159`): `c` + 8 + 8 + 4 random hex. | New `postMergeRunId(runId, sha)` with the prefix `p`, one per suite launch. |
| Results table | `test_suite_results` (migrations 1910, 3000): `shift_id NOT NULL`, `status IN (passed, failed, flaky, timeout, skipped)`, `failures jsonb` (strings), `kind` includes `unit`. Written only by the `TestSuiteReported` projection (`projections/runs.ts:62`). Readers filter by `shift_id` or `card_id` (`suiteResultsOf`, `integration-tests.ts:223`, shown in the card's SuiteResults panel). | Needs a nullable `shift_id`, a post-merge marker and a could-not-run outcome. |
| Setting pattern | `full_suite_after_finalize` (migration 1530, `ProjectFullSuiteSet`, `setFullSuite` in `commands/projects.ts:412`, `PUT /api/projects/:id/full-suite`, `queries/misc.ts:143`, `FullSuitePanel`, `ProjectSettings.tsx:530`). | Copy it for the new setting. |
| Wording | `RELATED_SCOPE_NOTE` (`checks/related-scope.ts:8-9`), used in `run.ts:655`. Asserted literally in `apps/runner/test/check-services.test.ts:233,272` and `handoff-checks-offline.test.ts:634`. Documented in `docs/RUNNER.md:2588`. | `packages/shared/src/cards/lean-v6.ts:230` ("the full suites run in Test") is GWP-118's unfinished-suites note. It is still true (they run in Test), so **leave it**. |
| Busy signal | `ActiveShift.checksRunning` and `s.regressionUnits` in the supervisor. `supervisor.shiftCap()` / `slotsInUse` (line ~1088). `CiExecutor.active()`. | Enough to decide "the workstation is busy" without any new state. |

## 3. Options

**A. A server-side run queue plus a new runner command `postmerge.run` (the `ci.run` pattern).** Chosen.
The server holds the coalescing state in a table and picks the workstation. The runner runs one post-merge run at a
time in its own queue and waits while it is busy. The answer comes back as the command result.
- Pros: coalescing is decided in one transaction with a DB guarantee, the state survives restarts, the page reads the
  table, the deadlines and the sweep are proven code, and no shift or agent is involved.
- Cons: a new table, new events and a new command, so the change is large.

**B. A scheduled tester "suite card" per merge that runs the unit suites (extend `RegressionUnits`).**
Rejected. It takes a shift slot and an agent, shows up on the board (the requirement says never block the board), and
coalescing cards is awkward.

**C. Runner-local only: the runner watches its own merges.** Rejected. Coalescing must be per repository and branch
across workstations. The page and GWP-188 need server state.

**D. Reuse `runHandoffChecks` with narrowing switched off.** Rejected as the entry point. It is built around a
handoff: budgets, the related selection, `handoffCmd`, the refusal text and the cache. A flag would weaken the
"never narrowed" guarantee. Reuse its exported helpers instead.

## 4. Design

### 4.1 Data model (migration `apps/server/migrations/3044_post_merge_units.sql`, or the next free number)

```sql
-- Run the full unit suites after each merge (GWP-187): default on, existing projects get it on.
ALTER TABLE projects ADD COLUMN post_merge_units boolean NOT NULL DEFAULT true;

CREATE TABLE post_merge_runs (
  id              uuid PRIMARY KEY,
  org_id          uuid NOT NULL,
  project_id      uuid NOT NULL,
  repo_id         uuid NOT NULL,
  branch          text NOT NULL,
  card_id         uuid NOT NULL,            -- the newest merged card (the one whose merge produced the head)
  card_ids        uuid[] NOT NULL,          -- every merged card folded into this run, oldest first (GWP-188 candidates)
  commit          text,                     -- requested head (merge commit); null = the branch tip at run time
  ran_commit      text,                     -- what the runner actually checked out
  status          text NOT NULL CHECK (status IN ('waiting','running','done','not_run','cancelled')),
  workstation_id  uuid,                     -- the dispatch target; for 'waiting', the hint (the last merging workstation)
  command_id      uuid,
  reason          text,                     -- not_run / cancelled: why
  reason_kind     text,                     -- no_workstation | never_picked_up | timed_out | interrupted | checkout | runner_error | setting_off
  suites          jsonb NOT NULL DEFAULT '[]', -- PostMergeSuiteResult[] (section 4.4), including capped output tails
  run_budget_ms   bigint,
  deadline_at     timestamptz,
  requested_at    timestamptz NOT NULL,
  dispatched_at   timestamptz,
  started_at      timestamptz,
  finished_at     timestamptz,
  event_seq       bigint
);
-- Coalescing guaranteed by the database: at most one waiting and one running run per repository and branch.
CREATE UNIQUE INDEX post_merge_runs_one_waiting ON post_merge_runs (project_id, repo_id, branch) WHERE status = 'waiting';
CREATE UNIQUE INDEX post_merge_runs_one_running ON post_merge_runs (project_id, repo_id, branch) WHERE status = 'running';
CREATE INDEX post_merge_runs_latest ON post_merge_runs (project_id, repo_id, branch, finished_at DESC)
  WHERE status IN ('done','not_run');

-- Post-merge suite results have no shift; the marker and the could-not-run outcome.
ALTER TABLE test_suite_results ALTER COLUMN shift_id DROP NOT NULL;
ALTER TABLE test_suite_results ADD COLUMN post_merge_run_id uuid;
ALTER TABLE test_suite_results ADD COLUMN outcome text CHECK (outcome IN ('passed','failed','could_not_run'));
CREATE INDEX test_suite_results_post_merge ON test_suite_results (post_merge_run_id) WHERE post_merge_run_id IS NOT NULL;
```

Post-merge rows in `test_suite_results`:
- `card_id`: the run's `card_id`.
- `shift_id` and `agent_id`: NULL.
- `kind`: `'unit'`.
- `commit`: `ran_commit`.
- Counts: from the result.
- `failures`: `"<file> > <test name>"` strings (≤ 50, ≤ 300 chars each).
- `post_merge_run_id`: set. `outcome`: set.
- `status`: `passed → 'passed'`, `failed → 'failed'`, `could_not_run → 'skipped'`, with `note = 'could not run: <reason>'`.
  This keeps `SuiteStatusSchema` and the tester's `aom test suite` contract unchanged. `outcome` is the source of truth
  for post-merge rows.

Existing readers keep working. They filter by `shift_id` (NULL never matches), or by `card_id`: the card view then also
lists the post-merge rows, labelled (section 4.6). The flaky count only counts `status='flaky'`. Add `post_merge_runs`
to the projection table list (`projections/index.ts`, near `ci_runs`, line ~369) and to the project-deletion cleanup
the same way `ci_runs` is handled.

### 4.2 Events (packages/shared, `events/run.ts`; the setting event in `events/project.ts`)

| Event (project stream) | Payload | Projection |
| --- | --- | --- |
| `ProjectPostMergeUnitsSet` | `{projectId, enabled, by}` | `projects.post_merge_units` |
| `PostMergeRunQueued` | `{runId, orgId, projectId, repoId, branch, cardId, commit, workstationHint}` | insert row `status='waiting'`, `card_ids=[cardId]` |
| `PostMergeRunCoalesced` | `{runId, cardId, commit, workstationHint}` | waiting row: `card_id`, `commit`, `workstation_id` replaced; `card_ids = array_append` |
| `PostMergeRunDispatched` | `{runId, workstationId, commandId, runBudgetMs, deadlineAt}` | `status='running'`, `dispatched_at` |
| `PostMergeRunStarted` | `{runId, workstationId, deadlineAt}` | `started_at`, `deadline_at` (start + budget) |
| `PostMergeRunFinished` | `{runId, status:'done'\|'not_run'\|'cancelled', ranCommit, reason, reasonKind, suites: PostMergeSuiteResult[]}` | updates the row. For `done`, one `test_suite_results` row per suite (section 4.1), `event_seq = e.seq` |

The `ProjectCreated` legacy lean-key branch (`projections/projects.ts:264`) turns off only `full_suite_after_finalize`.
Do not touch the new column there.

### 4.3 Shared types (`packages/shared/src/runs/post-merge.ts`, new, exported from the index)

```ts
export const POST_MERGE_UNITS_CAPABILITY = 'post-merge-units:1';
export const POST_MERGE_DELIVERY_MS = 60 * 60_000;      // to be picked up
export const POST_MERGE_QUEUE_MS = 6 * 60 * 60_000;     // may wait for an idle workstation
export const POST_MERGE_SLACK_MS = 15 * 60_000;         // checkout + offline install on top of the suites' own limits
export const POST_MERGE_FAILING_MAX = 50;
export const POST_MERGE_OUTPUT_TAIL = 8_000;           // per suite, kept in post_merge_runs.suites for GWP-188

export const PostMergeRunPayloadSchema = z.object({
  runId: z.uuid(), projectId: z.uuid(), projectKey: z.string().max(40),
  repo: z.object({ id: z.uuid(), name: z.string(), remoteUrlNormalized: z.string() }),
  branch: z.string(), commit: z.string().max(64).nullable(),
  suites: z.array(IntegrationSuiteSchema).max(UNIT_SUITES_MAX),   // confirmed unit suites of the repo, resolved at dispatch
  testServices: LocalTestServicesSchema.default([]),
  projectPath: z.string().optional(),
});
export const PostMergeSuiteResultSchema = z.object({
  name: z.string().max(60),
  outcome: z.enum(['passed', 'failed', 'could_not_run']),
  reason: z.string().max(500).nullable(),               // could_not_run: why; failed without a named test: the summary
  passed: z.number().int().min(0), failed: z.number().int().min(0), skipped: z.number().int().min(0),
  durationMs: z.number().int().min(0),
  failing: z.array(z.object({ file: z.string().max(300), name: z.string().max(300) })).max(POST_MERGE_FAILING_MAX),
  outputTail: z.string().max(POST_MERGE_OUTPUT_TAIL).nullable(),
});
export const PostMergeRunResultSchema = z.object({
  runId: z.uuid(), status: z.enum(['done', 'not_run']), commit: z.string().max(64).nullable(),
  reason: z.string().max(500).nullable(),
  reasonKind: z.enum(['checkout', 'interrupted', 'runner_error']).nullable(),
  suites: z.array(PostMergeSuiteResultSchema), durationMs: z.number().int().min(0),
});
```

Also:
- `protocol/runner.ts`: add `'postmerge.run'` to `RunnerCommandNameSchema` and `CommandPayloadSchemas`, and a
  `postmerge.progress` message `{runId, phase:'started'}` next to `CiProgressSchema` (line 2475).
- Brief `project` object (`protocol/runner.ts:423`): `postMergeUnits: z.boolean().optional()`.
- `api/projects.ts`:
  - `postMergeUnits: z.boolean().optional()` on the project detail.
  - `SetPostMergeUnitsRequestSchema {enabled}`.
  - `PostMergeRunsResponseSchema` (section 4.6).
- `TestSuiteResultDtoSchema`: optional `postMerge: {runId, outcome}`.

### 4.4 Server (`apps/server/src/commands/post-merge-suites.ts`, new)

**Trigger (finalize.ts).** Inside the success branch of `applyFinalizeResult`, when `action === 'merge'` and
`card.repo_id` is set, record `postMerge = { projectId, orgId, repoId, branch: card.base_branch ?? 'main', cardId,
commit: result.mergeCommit ?? null, workstationId }` in a local variable. **After** the `withAppendTx` resolves, call:

```ts
if (postMerge) await queuePostMergeRun(ctx, postMerge).catch((err) => ctx.log.warn({ err }, 'post-merge run not queued'));
```

It runs in its own transaction, so a failure there can never roll back or hold the finalize (requirement 3). The
`full_suite_after_finalize` block is not changed.

**`queuePostMergeRun(ctx, m)`** (one `withAppendTx`):
1. `SELECT pg_advisory_xact_lock(hashtext('post-merge:' || repoId || ':' || branch))`. This serializes concurrent
   finalizes of the same repository and branch (precedent: `delivery/ci-manual.ts:82`).
2. Read `projects.post_merge_units` and `integration_tests`. If the setting is off, or `unitSuites(settings, repoId)` is
   empty, return and queue nothing.
3. If a `waiting` row exists for (project, repo, branch), append `PostMergeRunCoalesced` (newest card, commit and
   workstation hint) and stop.
4. Otherwise append `PostMergeRunQueued`. If no `running` row exists, call `dispatchWaiting(tx, ...)` in the same
   transaction.
5. After the commit, `ctx.services.gateway.deliverPending(ws)` (as in `requestCiRun`).

Result: the first merge runs at once, and any number of merges during a run fold into the single `waiting` row, which
always holds the newest head and card. The unique partial indexes make a second waiting or running row impossible even
if the code is wrong.

**`dispatchWaiting(tx, projectId, repoId, branch)`**:
- If the setting is now off: `PostMergeRunFinished{status:'cancelled', reasonKind:'setting_off'}`.
- Pick the workstation:
  - the row's hint (the merging workstation) when it is active and has `POST_MERGE_UNITS_CAPABILITY`;
  - else the first `projectWorkstations(tx, projectId)` (`commands/workstation-setup.ts:42`) with the capability.
  - None: `PostMergeRunFinished{status:'not_run', reasonKind:'no_workstation', reason:'no workstation of the project can
    run the unit suites after a merge (it needs an up-to-date runner)'}`.
- Budget: `Σ suite.timeoutMin * 60_000 + POST_MERGE_SLACK_MS`. Deadline:
  `now + POST_MERGE_DELIVERY_MS + POST_MERGE_QUEUE_MS + budget`.
- Payload: the suites resolved now (full suite objects, kind unit, confirmed, this repo), plus `testServices` from
  `projects.test_services` and `projectPath` (derive it the same way `runner-gateway/brief.ts` does for the brief).
- `enqueueRunnerCommand(tx, ws, 'postmerge.run', payload, now + POST_MERGE_DELIVERY_MS)`, then
  `PostMergeRunDispatched`.

**`applyPostMergeRunResult(ctx, workstationId, commandId, payload, ok, result, error)`**, routed from
`runner-gateway/handlers.ts` next to `ci.run` (line 940):
- `completeCommand`, then load the run (must be `running`).
- If `ok` is false or the result does not parse: `not_run`, `reasonKind:'runner_error'`.
- Else `PostMergeRunFinished` with the runner's status, commit and suites.
- Then, in the same transaction under the same advisory lock, `dispatchWaiting(...)` for that repository and branch.
- After the commit: `deliverPending` and `onPostMergeRunFinished(ctx, outcome)` inside a `.catch` log.

**`applyPostMergeRunProgress`**: copy `applyCiRunProgress`. On `started`, `PostMergeRunStarted`, and the deadline
becomes start + budget.

**`sweepStalePostMergeRuns(ctx)`**: copy `sweepStaleCiRuns`. Call it from `delivery/triggers.ts` next to line 226.
- A `running` row past its deadline, or whose command expired without pickup, gets `not_run` with `reasonKind`
  `never_picked_up` or `timed_out`.
- Its command is failed.
- Then dispatch the waiting row of that repository and branch, and call the hook.

**Outcome hook (requirement 7)**, the one function GWP-188 fills in:

```ts
export interface PostMergeRunOutcome {
  runId: string; orgId: string; projectId: string; repoId: string; repoName: string; branch: string;
  commit: string | null;          // ran_commit
  cardId: string; cardIds: string[];
  /** Set when the whole run did not run (no suites): reasonKind tells transient ones (never_picked_up, interrupted) apart. */
  runError: { reason: string; kind: string } | null;
  suites: PostMergeSuiteResult[]; // passed | failed (failing: file + name, outputTail) | could_not_run (reason)
}
/** Called once per finished run (done or not_run, never cancelled), after its results are stored. GWP-188 opens bug cards / Desk items here. */
export async function onPostMergeRunFinished(_ctx: Ctx, _o: PostMergeRunOutcome): Promise<void> {}
```

Also export `postMergeRunOutcome(db, runId)`, which builds the outcome from the row. Tests can use it, and GWP-188 can
use it to compute "since the last green run" from earlier `done` rows of the same suite (their `ran_commit` and
`card_ids`).

**Setting.** Add `setPostMergeUnits(ctx, user, org, projectId, enabled)` in `commands/projects.ts`, a copy of
`setFullSuite`:
- same Owner / org Owner / Admin check, `forbidden` otherwise;
- no-op when unchanged;
- appends `ProjectPostMergeUnitsSet`.

Route: `PUT /api/projects/:id/post-merge-units` in `routes/projects.ts` (after `/full-suite`, line ~475), returning
`getProjectDetail`. Add `postMergeUnits: p.post_merge_units ?? true` in `queries/misc.ts:143` and in the brief's
project object (`runner-gateway/brief.ts`, near line 358).

**Read API.** `GET /api/projects/:id/post-merge-runs` (project members, the same visibility as project detail) →
`PostMergeRunsResponse`:

```ts
{ enabled: boolean,
  repos: Array<{ repoId, repoName, branch,
    latest: null | { runId, status: 'done'|'not_run', verdict: 'passed'|'failed'|'could_not_run',
                     commit, shortCommit, cardRef, cardRefs: string[], workstationName, finishedAt, reason,
                     suites: Array<{ name, outcome, reason, passed, failed, skipped, durationMs, failing: string[] /* ≤20 "file > name" */ }> },
    current: null | { status: 'waiting'|'running', commit, cardRef, startedAt } }> }
```

`verdict`:
- `failed` if any suite failed;
- else `could_not_run` if the run was `not_run` or any suite could not run;
- else `passed`.

One entry per active repository: the working branch first, plus any other branch that has runs. A repository with no
finished run has `latest: null` ("not run yet").

### 4.5 Runner

**`apps/runner/src/checks/post-merge.ts`** (new), `class PostMergeRuns`, shaped like `CiExecutor`:
- `run(p)` is idempotent per `runId`: an in-flight map, `<root>/post-merge/<runId>/result.json`, and `started.json`.
  A redelivery after a restart answers `not_run`, `reasonKind:'interrupted'`.
- Its own queue of **one** run at a time.
- `inFlight()` is **not** counted by the restart or update guard: a runner update never waits hours for it.

`execute(p)`:
1. `await this.waitIdle()`, then send `postmerge.progress started`.
2. `detachedCheckout({ findRepo, remoteUrlNormalized: p.repo.remoteUrlNormalized, branch: p.branch, commit: p.commit,
   dest: <root>/post-merge/<runId>/checkout, fetchSha: true })`. If it is refused: `not_run`, `reasonKind:'checkout'`,
   with the same reason texts as `CiExecutor.execute`.
3. `prepareWorktree({ worktree, projectPath, launch: (argv,key) => runs.checkLaunch({key, worktree, argv,
   network:'none'}), platform, trustLockfile: cfg.prepTrustLockfile !== false })`. If it failed, run the suites anyway:
   a suite that then cannot find its tool becomes `could_not_run`, and its reason gets the prefix "dependencies were
   not prepared: <step detail>; ".
4. For each suite, in order: `await this.waitIdle()` (it yields between suites), then:

   ```ts
   const l = await runs.checkLaunch({ key: `pm-${p.runId.slice(0,8)}-${ix}`, worktree, argv: suite.cmd,   // full cmd, never handoffCmd
     network: 'none', minimalHostEnv: true, services: allowedServices(decidePostMergeServices(p.testServices, ...)),
     runId: postMergeRunId(p.runId, commit), testRoot: true });
   const cap = await capture(l, resolve(worktree, suite.cwd), suite.timeoutMin * 60_000, signal, spawn, { lowPriority: true });
   ```

   Close `l.forwards` afterwards and remove `l.tmp`. An unsafe `cwd`, or a launch that throws, is `could_not_run`.
5. Classify, following the GWP-164 split and mirroring `run.ts:744-787`:
   - `failing = failingTestFiles(out)`, `env = environmentProblem(cap, failing, l)`,
     `v = judgeUnit(suite.timeoutMin, cap, failing)`.
   - `passed`: `v.status === 'passed'` and no `env`.
   - `failed`: `v.status === 'failed'`. This includes the "timed out, failure seen" case and "exit non-zero without
     naming a test", where `failing` is `[]` and `reason = v.summary`.
   - `could_not_run`: `env`, `v.noRun`, or `v.unfinished` (a timeout with no failure seen). `reason` is the env text or
     `v.summary`.
   - Counts: JUnit when `suite.junit` is set (`readJunit`), else `unitCounts(out).tests`, with
     `skipped = total - passed - failed`.
   - `failing` names come from the new `failingTests(out)` (below), prefixed with the suite `cwd` as `RegressionUnits`
     does. `outputTail` is the last `POST_MERGE_OUTPUT_TAIL` chars of `stripAnsi(output)`, passed through
     `redactSecrets`.
   - Log to `<logs>/post-merge/<runId>/unit-<suite>.log`. Keep the last 20 runs.
6. `finally`: `checkout.cleanup()`, then return
   `{runId, status:'done', commit: checkout.commit, suites, durationMs}`.

**Busy / low priority (requirement 3).** `waitIdle()` polls `deps.busy()` every 15 s (the sleep is injectable for
tests) until it returns false. It never waits past the run's abort signal; the server deadline is the backstop.
`busy()` is wired in `runner.ts`:

```ts
busy: () => supervisor.checksBusy() || ciExec.active() > 0 || supervisor.slotsInUse() >= supervisor.shiftCap().max
```

with a new `supervisor.checksBusy()`: true when any active shift has `checksRunning`, or a `regressionUnits` run in
`waiting`/`running`. Because `waitIdle` runs before every suite, a handoff check that starts mid-run gets the next gap.
A suite already running is not killed; it runs at OS niceness 10.

`capture()` (`run.ts:161`) gains an optional 6th parameter `opts?: { lowPriority?: boolean }`. After spawn it calls
`os.setPriority(child.pid, 10)` in a try/catch (best effort; children inherit it). The handoff path does not pass it,
so nothing changes there. The post-merge run never takes a shift slot, and no handoff or shift waits for it.

**Test services.** `decideCheckServices` only allows a builder's card shift (`test-services.ts:319`). Extract the
per-service checks into `decideServiceRoute(s, platform, runnerPorts)` and add
`decidePostMergeServices(services, platform, runnerPorts)`, which applies the same host, port, runner-port and
reserved-port rules without the role gate. `decideCheckServices` keeps its behaviour by calling the shared helper.

**`checks/units.ts`.**
- `postMergeRunId(runId, sha)`: `p` + 8 of the run id + 8 of the sha + 4 random hex, lowercase `[a-z0-9]`, 21 chars.
  This keeps `aom_test_<id>` short and distinct per suite launch.
- `failingTests(output): Array<{file, name}>` (≤ 50):
  - vitest `FAIL  <file> > a > b` lines: name `a > b` (the same regex start as `failingTestFiles`);
  - jest `FAIL <file>` blocks followed by `● a › b` lines;
  - a `FAIL <file>` with no test line: `{file, name: ''}`.

**`runner.ts`.**
- `createPostMergeRuns()`, next to `createCiExecutor` (line 4373).
- The command branch `command === 'postmerge.run'`: `done(true, await this.postMerge.run(parse(payload)))`. It is
  awaited the same way `ci.run` is, so check that long `ci.run` commands do not hold other commands.
- Announce `POST_MERGE_UNITS_CAPABILITY` with the other capabilities.

**Wording (requirement 6).** In `checks/related-scope.ts`, replace the constant with:

```ts
export const RELATED_SCOPE_BASE = "related scope too wide: ran the package's own tests";
export const relatedScopeNote = (postMergeUnits: boolean): string =>
  postMergeUnits ? `${RELATED_SCOPE_BASE}; the full unit suites run after the merge` : RELATED_SCOPE_BASE;
```

- `RunChecksInput` gains `postMergeUnits?: boolean`, and `run.ts:655` uses `relatedScopeNote(i.postMergeUnits === true)`.
- Both `runHandoffChecks` calls in the supervisor (lines 5186 and 5708) pass
  `postMergeUnits: msg.brief.project.postMergeUnits === true`. An older server that does not send the flag gets the
  "off" wording, which mentions no later run.
- Update `check-services.test.ts:233,272` and `handoff-checks-offline.test.ts:634`.
- Do not change `lean-v6.ts:230` (GWP-118's unfinished suites really do run in Test).

### 4.6 Web

- New `apps/web/src/components/PostMergeUnitsPanel.tsx`, placed right after `FullSuitePanel` in
  `ProjectSettings.tsx` (line ~532), `<div id="post-merge-units">`, under the same `repoUi` condition and the same
  `canChange` expression. It contains:
  - The checkbox "Run the full unit suites after each merge" (`data-testid="post-merge-units-toggle"`, state badge
    `post-merge-units-state`). It is disabled for non-admins, with the same read-only note as FullSuitePanel
    (`post-merge-units-readonly`).
  - One line of help: every merge into a working branch runs all confirmed unit suites of that repository in full;
    merges during a run are folded into one more run on the newest commit; it waits while the computer is busy and
    never holds a card.
  - Per repository (`data-testid="post-merge-repo-<name>"`): **green** "passed at <commit> after <card>"; **red** with
    the failing suites and up to 20 failing tests; **could not run** with the reason; or **not run yet**. Add "running
    now" or "another run is waiting" when `current` is set.
- `api/queries/projects.ts`: `useSetPostMergeUnits(id)` (a copy of `useSetFullSuite`) and `usePostMergeRuns(id)`
  (`['project', id, 'post-merge-runs']`, with a gentle refetch interval while `current` is set).
- `components/runs/SuiteResults.tsx`: a row with `postMerge` shows "after the merge, commit <short>", and
  "could not run" (amber) when `postMerge.outcome === 'could_not_run'` instead of the `skipped` badge.
- `FullSuitePanel` is not changed (still E2E only).

### 4.7 Docs

- `docs/ARCHITECTURE.md`:
  - the event table rows for the new events (next to `ProjectFullSuiteSet`, line 683);
  - in the finalize section, what runs after a merge and how runs are coalesced;
  - in the checks section, the post-merge run versus narrowed handoff runs;
  - the new table;
  - a note that GitHub CI on development is not needed for this.
- `docs/RUNNER.md:2588`: the new wording and a short "post-merge unit run" section (the command, the busy wait,
  niceness, `AOM_TEST_RUN_ID` with the `p` prefix, the not-restart-blocking rule).
- `docs/USER-GUIDE.md` project settings, and the help article `apps/web/src/help/articles/testing-and-finalization.md`.
  The handoff regenerates the assistant pack when articles change. Optionally add a what's-new entry like
  `whats-new/entries/2026-10-10-full-suite-switch.md`.

## 5. Risks

- **Finalize must stay unaffected.** The queueing runs after the finalize transaction and is caught. Test: make
  `queuePostMergeRun` throw, and the card still ends in done.
- **Starvation on a busy workstation.** With every slot full the run waits. It runs as soon as a slot frees or the
  checks stop. After 6 h (`POST_MERGE_QUEUE_MS`) the sweep marks it `not_run`/`timed_out` and the waiting run (if any)
  goes next. The next merge queues again.
- **A fresh checkout plus an offline install per run** costs disk and minutes. pnpm hardlinks from the shared store.
  Clean up in `finally`. A cloud checkout fills the core submodule (`fillDeploySubmodules`).
- **`shift_id` becomes nullable.** Check every `test_suite_results` reader for an assumption that it is non-null
  (`grep test_suite_results`). They all filter by `shift_id = $1` or `card_id`.
- **Test-name parsing is best effort.** The file is always known. The fingerprint for GWP-188 is file + name, with the
  name `''` when the output gives none.
- **Coalescing races.** These are covered by the advisory lock plus the unique partial indexes. Dispatching the next
  run happens in the same transaction as recording the finished one.

## 6. Acceptance criteria → design → tests

| AC | Design | Test |
| --- | --- | --- |
| A merge with the setting on queues exactly one run; off queues none | `queuePostMergeRun` (setting and suites check), called from finalize after the transaction | server `post-merge-queue.test.ts` (model: `full-suite-setting.test.ts`): finalize a merge → one `post_merge_runs` row `running` + one `postmerge.run` command; setting off → no row, no command; `action` pr/push → none; repo without unit suites → none |
| Three merges during a run → exactly one more run on the newest head | the waiting row + `PostMergeRunCoalesced`; `dispatchWaiting` on finish | same file: merge A (running), merges B, C, D → one `waiting` row with D's commit/card, `card_ids=[B,C,D]`; apply A's result → the waiting row is dispatched with `commit = D`; 2 commands in total |
| Full cmd, not handoffCmd or narrowed; distinct `AOM_TEST_RUN_ID` | `PostMergeRuns.execute` launches `suite.cmd` with `postMergeRunId` | runner `post-merge-runs.test.ts`: suites with `handoffCmd` set → the recorded launch argv equals `cmd`; capture timeout = `timeoutMin*60000`; the `runId`s are distinct across suites and runs and start with `p`; `handoffUnitRuns`/`narrowUnitRun` are not called |
| Never blocks; waits while busy | separate transaction, own queue, `waitIdle`, niceness, no shift slot | runner: `busy()` true → no checkout or launch until it flips (injectable sleep); a handoff check started between suites delays the next suite. Server: finalize succeeds when queueing throws |
| Results stored with commit, counts, failing names, the post-merge marker | the `PostMergeRunFinished` projection → `test_suite_results` rows | server: apply a result with one passed, one failed (2 tests) and one could-not-run suite → 3 rows: `post_merge_run_id`, `outcome`, `commit`, counts, `failures` "file > name", `shift_id` NULL, `card_id` = the newest card. Runner: `failingTests` parser cases (vitest, jest, file only) |
| The page shows green / red with tests / could not run / not run yet | `GET /post-merge-runs` + `PostMergeUnitsPanel` | server: the query's verdict per repo. Web `post-merge-units-panel.test.tsx`: the four states render, failing tests listed |
| Setting default on, Owner/Admin only, next to FullSuitePanel; full suite stays E2E | migration default true; `setPostMergeUnits`; panel placement | server: a new project's detail has `postMergeUnits: true`; a member gets 403, owner and org admin 200; `full_suite_after_finalize` on + merge → the E2E card is still spawned and the post-merge run is queued. Web: disabled with the read-only note for non-admins |
| Wording on / off; check-services tests updated | `relatedScopeNote(on)` + brief flag | runner: update `check-services.test.ts` (on wording) and `handoff-checks-offline.test.ts`; add the off case (no "after the merge", no "in Test") |

Before handoff, run the full unit suites of apps/server, apps/runner, apps/web and packages/shared. The devbox check
(AC 9 of the parent) is for after release.

## 7. Recommendation

Build option A as designed. It is a large change: a new table, events, a runner command and a page. One builder works
the group post-merge-suites in order. GWP-188 then only fills in `onPostMergeRunFinished`, and GWP-189 adds an image
step to `PostMergeRuns.execute` and an `images` entry to the result.
