# GWP-383: run a regression's full suite as a runner job, in batches, outside the agent sandbox

Status: design, ready to build. GuildwiseHQ only (`packages/shared`, `apps/server`, `apps/runner`, `apps/web`, docs).
No change in guildwise-cloud. Builders do not touch `e2e/**`; the one E2E file change is recorded for the tester (8.3).

## 1. Question

A regression (phase follow-up regression, regression loop rerun, scheduled regression, "Run the full suite now", the
automatic suite after finalize) creates a suite card (`card_type='regression'`, `origin IN ('full_suite','regression')`)
that a tester shift claims and runs the whole Playwright suite in. In GWP-279 and GWP-351 that reached about a third of
799 tests: the shift's Bash call is killed after 11 to 15 minutes, there is no Docker, and the agent sandbox adds failures
CI does not see. Where should the full run live instead, how is it batched and bounded, how do results reach the server,
the owner and the tester, and what does the tester still do?

## 2. Findings

### 2.1 What exists and can be reused

| Need | Existing piece | Where |
|---|---|---|
| A runner job outside every agent shift, idempotent per id, restart-safe | `PostMergeRuns` (`postmerge.run` command): one run at a time, own queue, `started.json`/`result.json` per run id, a redelivery after a restart answers `interrupted`, a left checkout is swept at start, niced processes, waits while the workstation is busy and reports `waiting`/`resumed` so the server moves the deadline | `apps/runner/src/checks/post-merge.ts`; server `commands/post-merge-suites.ts` (`dispatchWaiting`, `applyPostMergeRunResult`, `applyPostMergeRunProgress`, `sweepStalePostMergeRuns`) |
| A disposable test copy of a commit, never a card's or a developer's tree | `detachedCheckout({ commit, fetchSha: true, dest: <data>/post-merge/<id>/checkout })` and `prepare` (offline install) | `apps/runner/src/delivery/checkout.ts`, `toolchain/prepare-worktree` |
| Launch outside the agent sandbox | `RunsManager.checkLaunch` (the run-step sandbox: credential folders and the runner data dir masked, scrubbed env, offline package env, private `/tmp`, `AOM_TEST_RUN_ID`, `testRoot`, `network: 'host'` used by the suite card's unit suites). It never goes through `sandboxFor`/`ensureSandbox` (those build the agent's Claude Code sandbox) | `apps/runner/src/runs/manager.ts:1560` |
| Docker within the computer's ceiling | `localRunDockerOff(policy)` = `ceiling.docker`, Docker mode not `none`, setup done; ANDed with the project's `run_settings.allowDocker`. Run steps that use Docker already run "outside the sandbox: Docker" under exactly this rule | `apps/runner/src/runs/docker-local.ts`, `runs/manager.ts:1509` |
| Redaction | `redactSecrets` + `stripAnsi` (`maskCiLog`, `ciLogTail`) | `apps/runner/src/secrets/redact.ts`, `ci/run-jobs.ts:97` |
| Measured results, the agent's word never a "passed" | `RegressionUnits` (`test.suite` with `measured: true`; `passProblem` refuses `aom test pass`; `failSections` adds `Bug:` sections) | `apps/runner/src/checks/regression-units.ts`, `supervisor.ts:6529` |
| Bug cards from a suite card's fail note | `suiteOutcomeEvents` (one bug per `Bug:` section, de-duplicated against open bugs, desk notice, `FullSuitePassed/Failed`, regression loop) | `apps/server/src/commands/testing.ts:68`, `commands/shifts.ts:663` |
| Owner's progress view pattern | `PostMergeUnitsPanel` + `usePostMergeRuns` (polls while a run is current) | `apps/web/src/components/PostMergeUnitsPanel.tsx`, `api/queries/projects.ts:235` |
| Playwright browser for runner launches | `RunsManager.browsersPath()` sets `PLAYWRIGHT_BROWSERS_PATH` (the checksum-verified shared cache) | `runs/manager.ts:1476` |
| Playwright suite detection | `e2eSuiteEvidence(repo)` (config file or `@playwright/test`) | `apps/runner/src/toolchain/playwright.ts:54` |

### 2.2 The GWP E2E suite, as the job will meet it

- `e2e/playwright.config.ts`: `workers: 1`, `fullyParallel: false`, 112 projects with `dependencies` chains (the longest about
  23 projects, about 176 tests); one server and one database per Playwright invocation (per-run DB `aom_e2e_<AOM_TEST_RUN_ID>`,
  free port per run). **A project and its whole dependency closure must run in the same invocation**; `--shard` does
  not help. GWP-381's analysis (2.2 there) still holds.
- Prerequisites: the repository build (`pnpm build`; the harness starts `apps/server/dist` and `apps/runner/dist`), the
  declared local test services (Postgres 5433, Mailpit 8025/1025, hosted build 4710), the Chromium headless shell.
- `DOCKER_PROJECTS` (deploy-setup, deploy-connect, deploy-move, journey-containers(+teardown), deploy-setup-journey) need
  the Docker daemon. `storage-vault` and `approval-passkey` skip themselves only when `AOM_SHIFT_TOKEN`/`AOM_SHIFT_ID` are
  set (`e2e/support/env.ts:333`). A runner job does not set them (the run-step env drops every `AOM_*` host variable), so
  **these two projects run in the job**, which a tester shift and even a DevOps shift never could (GWP-381 risk R1 goes away).
- Baseline outside the sandbox (README): about 4.4 s per executed test. 799 tests ≈ 60 min of test time; with dependency
  re-runs per batch and about 2 min of global setup per batch, a full job is expected at 1.5 to 2.5 h.

### 2.3 Time limits (what the card calls "shift limit")

- The 11 to 15 minutes are Claude Code's per-command cap (`BASH_DEFAULT_TIMEOUT_MS`/`BASH_MAX_TIMEOUT_MS`,
  `adapters/claude-code.ts`), not the stage's `maxShiftMinutes` (120).
- `effectiveShiftLimit` / `platformShiftCap` (`runner-gateway/shift-limit.ts`) bound **how many shifts run at once** on a
  workstation, not how long. A runner job is not a shift: like `postmerge.run` and `ci.run` it never takes a shift slot and
  has no `maxShiftMinutes`. "Exempt from the shift limit" therefore needs no change in `shift-limit.ts`; it is satisfied
  by the job not being a shift. The job gets its own overall timeout instead (4.6).

### 2.4 Who runs it

Every start route ends in the same place: a suite card queued at Test (`regressionRunEvents`, `requestFullSuite`,
`finalize.ts:1006`, `requeueEvents`, schedules). Hooking the job to "a suite card exists and has no job yet" covers all
routes without touching any of them (constraint "keep the existing ways to start a regression working").

## 3. Options

| | A. GWP-381 design: tester shift runs batches, longer per-command cap | B. Runner job, all batches in the run-step sandbox | **C. Runner job: run-step sandbox for normal batches, outside the sandbox only for Docker batches under the existing Docker rule (recommended)** | D. Runner job, everything unsandboxed |
|---|---|---|---|---|
| Card requirement 1 ("runner job, not a tester shift") | No | Yes | Yes | Yes |
| Agent-sandbox noise | Remains | Gone | Gone | Gone |
| Docker journeys | DevOps request | Cannot run | Run when project allows Docker and `ceiling.docker` | Run always (ignores the owner's switch) |
| Protection of the workstation (keys, runner data, credential folders) | Agent sandbox | Run-step sandbox | Run-step sandbox; Docker batches exactly as Docker run steps today | None: project code reads `~/.aom-runner` |
| Time bound | Shift (120 min) | Own job timeout | Own job timeout | Own job timeout |
| Cost | Large (batch state machine across shifts) | Medium | Medium/large | Medium |

**Recommendation: C.** It is what the card asks for, it reuses the post-merge job shape end to end, it keeps the
workstation's existing security rule (Docker leaves the sandbox only with the owner's two switches), and it removes the
agent sandbox from the run entirely. D was rejected because it hands the project's code the runner's own files for no
gain over C. A is what this card replaces.

## 4. Design

### 4.1 Overview

```
suite card created (any route)
  └─ server pass suiteJobPass: SuiteJobQueued → enqueue `suite.run` on a capable workstation; card pinned there
        runner SuiteJobs (new): checkout commit → prepare → build → list → plan batches → run batches one by one
          ├─ `suite.progress` (started / batch_started / batch_finished / waiting / resumed)
          └─ command result: SuiteJobResult (summary + non-passed tests); full per-test file stays on the workstation
  └─ server applySuiteJobResult: SuiteJobFinished; the suite card becomes claimable (tester)
        tester shift (same workstation): runner copies the results into the shift, prompt says "already run, do not rerun";
        tester files bugs with `aom test fail` (existing rules) or `aom test pass` (only if the job passed)
```

### 4.2 Shared types (`packages/shared/src/testing/suite-job.ts`, new; export from the index)

One schema module so GWP-384 (scope) and GWP-385 (CI comparison) read the same types.

```ts
export const SUITE_JOB_CAPABILITY = 'suite-job:1';
export const SUITE_TEST_STATUSES = ['passed', 'failed', 'skipped', 'not_run', 'timed_out'] as const;
export const SUITE_BATCH_STATUSES = ['passed', 'failed', 'skipped', 'not_run', 'timed_out'] as const;
export const SUITE_JOB_STATUSES = ['waiting', 'running', 'done', 'timed_out', 'not_run', 'lost', 'cancelled'] as const;
// verdict: passed (no failed/timed_out test, no not_run except excluded/no-Docker), failed, incomplete, no_suite
export const SUITE_JOB_TIMEOUT_MIN_DEFAULT = 240;   // 4.6
export const SUITE_JOB_FAILURES_MAX = 500;          // non-passed tests the server keeps
export const SUITE_JOB_MESSAGE_MAX = 1500;          // failure message per test (masked)
export const SUITE_JOB_LOG_TAIL_LINES = 40;         // per failed test and per batch (masked)
export const SUITE_JOB_MAX_ATTEMPTS = 3;            // 1 run + 2 resumes after a lost job

SuiteTestResultSchema = { suite, project, file, title (≤300), status, durationMs, batch (seq), commit,
                          message? (≤1500, masked), logTail? (string[], masked), notRunReason? (≤200) }
SuiteBatchResultSchema = { seq, suite, targets[], runProjects[], runsIn: 'sandbox'|'docker',
                           status, reason (≤500)|null, startedAt|null, durationMs,
                           counts {passed, failed, skipped, notRun, timedOut, total}, logTail[] (masked) }
SuiteJobSummarySchema  = { jobId, commit, branch, status, verdict, wallMs, startedAt, finishedAt,
                           counts {…, total}, batches: SuiteBatchResult[],
                           notRun: [{ what, reason, tests }],      // "deploy-setup: not run: no Docker", "job timed out", …
                           excluded: [{ name, reason }],           // filled by GWP-384's scope; [] here
                           docker: { available: boolean, reason: string|null },
                           prepare: [{ step, status, durationMs, reason }] }
SuiteJobPayloadSchema  = { jobId, cardId, projectId, projectKey, repo {id, name, remoteUrlNormalized}, branch,
                           commit|null, resume: boolean, attempt, jobTimeoutMin, batchTargetMin,
                           targetUrl?, allowDocker, testServices, projectPath?,
                           suites: SuiteJobE2eSuite[], excluded: [{name, reason}] }
SuiteJobResultSchema   = { jobId, status, commit|null, reason|null, reasonKind|null, summary: SuiteJobSummary|null,
                           tests: SuiteTestResult[] (non-passed only, ≤ SUITE_JOB_FAILURES_MAX), resultsSha256|null }
SuiteJobProgressSchema = msg('suite.progress', { jobId, phase: 'started'|'preparing'|'planned'|'batch_started'|
                           'batch_finished'|'waiting'|'resumed', batch?: {seq, of, targets, status?}, counts? })
```

`SuiteJobE2eSuite` = `{ name, cwd, kind: 'playwright'|'command', cmd?, playwrightConfig?, prepareCmd?, timeoutMin?,
projects?: string[] | null, dockerProjects?: string[] }`. This card fills it from the repository (4.4); GWP-384 fills
`projects`, `dockerProjects` and `excluded` from the owner's scope setting without changing the protocol.

Add `'suite.run'` to the command list and `'suite.progress'` to the runner message list in `protocol/runner.ts`, next to
`postmerge.run` / `postmerge.progress`. Add `suiteJob?: { jobId, status, verdict, commit, counts, batches, notRun }` to
the shift brief (only for a tester on a suite card that has a finished job).

### 4.3 Server (`apps/server`)

**Migration** `3057_suite_jobs.sql` (take the next free number on development; 3056 is the last today):

```sql
CREATE TABLE suite_jobs (
  id uuid PRIMARY KEY, card_id uuid NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  project_id uuid NOT NULL, org_id uuid NOT NULL, repo_id uuid NOT NULL, branch text NOT NULL,
  commit text,                      -- resolved by the runner at start (null until then)
  workstation_id uuid, command_id uuid, attempt int NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'waiting',   -- SUITE_JOB_STATUSES
  verdict text, reason text, reason_kind text,
  job_timeout_ms bigint NOT NULL, deadline_at timestamptz,
  progress jsonb,                   -- {phase, batch:{seq, of, targets}, counts, at}
  summary jsonb, failures jsonb,    -- SuiteJobSummary, SuiteTestResult[] (non-passed)
  results_sha256 text,
  queued_at timestamptz NOT NULL, started_at timestamptz, finished_at timestamptz
);
CREATE UNIQUE INDEX suite_jobs_card_active ON suite_jobs(card_id) WHERE status IN ('waiting','running');
CREATE INDEX suite_jobs_project ON suite_jobs(project_id, queued_at DESC);
```

Events (`packages/shared/src/events/testing.ts`), projected into `suite_jobs` (`projections/testing.ts`, register the
table in the projection list in `projections/index.ts` so a rebuild keeps it): `SuiteJobQueued`, `SuiteJobDispatched
{workstationId, commandId, deadlineAt}`, `SuiteJobProgress {phase, batch?, counts?, deadlineAt?}`, `SuiteJobFinished
{status, verdict, commit, reason, reasonKind, summary, failures, resultsSha256}`, `SuiteJobRequeued {attempt, reason}`.
`SuiteJobProgress` is appended only for `started`, `planned`, `batch_started`, `batch_finished`, `waiting`, `resumed`
(dozens per job, not per test).

**New `commands/suite-jobs.ts`** (shape copied from `post-merge-suites.ts`):

- `suiteJobPass(ctx)` (called from the dispatcher loop next to `regressionLoopPass`): for each suite card at Test,
  status queued, without a `suite_jobs` row, whose project has a capable workstation: append `SuiteJobQueued` and
  `dispatchSuiteJob`. A project with **no** capable workstation (an older runner) gets no job; the card runs the old way
  and gets one card note: "The Guildwise app on <computer> is too old to run the suite as a job; update it." (keeps
  every route working during a mixed-version rollout).
- `dispatchSuiteJob(tx, job)`: workstation = the card's `home_workstation_id` when capable (phase follow-ups pin it),
  else the first active capable workstation of the project. `enqueueRunnerCommand(tx, ws, 'suite.run', payload,
  expires = now + SUITE_JOB_DELIVERY_MS (2 h))`, `SuiteJobDispatched`, and set the card's `home_workstation_id` to `ws`
  (on the event) so the tester shift lands where the results are. Deadline = now + delivery + queue cap (6 h, as post-merge)
  + `job_timeout_ms` + 15 min slack.
- `applySuiteJobProgress` (handler for `suite.progress`): validate the job belongs to the sending workstation; append the
  event; `waiting`/`resumed` move the deadline exactly like `applyPostMergeRunProgress` (never beyond start + queue cap +
  timeout).
- `applySuiteJobResult` (terminal command result in `runner-gateway/handlers.ts` next to `postmerge.run`): validate with
  `SuiteJobResultSchema`; `reasonKind === 'interrupted'` (runner restart) or no answer by the deadline
  (`sweepStaleSuiteJobs`, called from the same sweep as `sweepStalePostMergeRuns`) → **lost**: if `attempt <
  SUITE_JOB_MAX_ATTEMPTS` append `SuiteJobRequeued` and dispatch again with `resume: true` (same `jobId`, the runner skips
  finished batches, 4.5); else `SuiteJobFinished {status: 'lost', verdict: 'incomplete'}`. Otherwise append
  `SuiteJobFinished` with the runner's status and verdict. Nothing in this path can produce `verdict: 'passed'` except a
  runner summary with status `done` and verdict `passed`, re-checked on the server with the pure `suiteJobVerdict(summary)`
  (shared), never trusted blindly.
- `suiteJobsOf(db, projectId)` for the route `GET /projects/:id/suite-runs` (latest 10 jobs: card ref, status, verdict,
  commit, current batch, counts, per-batch rows, not-run list, wall time). Same visibility as `post-merge-runs`.
- Card cancelled or archived while its job waits or runs → `SuiteJobFinished {status: 'cancelled'}` and a best-effort
  `suite.cancel {jobId}` command (the runner aborts and answers `not_run`).

**Dispatch gate** (`dispatcher/candidates.ts`): a suite card with a `suite_jobs` row is claimable only when its latest
job is final (`done`, `timed_out`, `not_run`, `lost`; not `waiting`/`running`). A suite card without a row (older runner
fallback above) is unchanged.

**Brief** (`runner-gateway/brief.ts`, where `regressionUnits` is set at :559): for a tester on a suite card with a final
job, add `suiteJob` (4.2). Keep `regressionUnits` as it is (unit suites move into the job in GWP-384 if the owner's scope
selects them; out of scope here, see 6).

**Outcome** (`commands/shifts.ts:632-675`, `commands/testing.ts suiteOutcomeEvents`): unchanged rules. Add the job's
counts and `notRun` lines to the fail/pass note the server stores (from `suite_jobs.summary`, not from the agent).

**Config**: `AOM_SUITE_JOB_TIMEOUT_MINUTES` (`ctx.config.suiteJobTimeoutMinutes`, default 240, min 30, max 1440),
listed with the other platform settings and in `docs/SELF-HOSTING.md`. `AOM_SUITE_JOB_BATCH_MINUTES` (default 20, min 5,
max 120): the planner's target per batch.

### 4.4 What the job runs (until GWP-384 adds the owner's scope)

`suites` in the payload is built by the server from the project's confirmed `kind: 'e2e'` suites of the repository
(`IntegrationSuite`), and the runner completes it from the checkout:

1. A confirmed e2e suite whose `cwd` holds a Playwright config → `kind: 'playwright'` (batched by project, 4.5). Its
   `cmd` is not used for the run (the runner calls Playwright itself so it can choose projects), only `timeoutMin` as the
   floor of a batch timeout.
2. A confirmed e2e suite without a Playwright config → `kind: 'command'`: its `cmd` runs whole as one batch with its own
   `timeoutMin`; counts from `junit` when declared, else pass/fail from the exit code (one synthetic test per suite).
3. No confirmed e2e suite → the runner looks for a Playwright config with `e2eSuiteEvidence` in the checkout (the GWP
   case today if no suite is declared). Found → as 1 with cwd = the config's folder. Not found → verdict `no_suite`.

Prepare steps, in order, each recorded in `summary.prepare`: the offline dependency install (`deps.prepare`, as
post-merge); then `prepareCmd` when the suite declares one, else the repository root `package.json` `build` script
through the detected package manager (for GWP: `pnpm build`), else nothing. A failed prepare step ends the job as
`done` with verdict `incomplete`, every test `not_run` with the prepare reason (never passed).

New optional fields on `IntegrationSuiteSchema` (kind `e2e` only; validated): `prepareCmd?: Cmd`, `dockerProjects?:
string[]` (≤ 50 names, `^[A-Za-z0-9._-]{1,80}$`). Which projects need Docker comes from, in order: the suite's
`dockerProjects`; else the Playwright config's `metadata.dockerProjects` (string array) read from the listing; else
none. For GWP the tester adds `metadata.dockerProjects: DOCKER_PROJECTS` to `e2e/playwright.config.ts` (8.3), so no owner
action is needed.

`no_suite` (a repository without any end-to-end suite, including the toy repositories of the mock-runtime E2E specs):
the brief says the runner found no suite and the tester follows today's suite-card instructions. This keeps
`test-loop.spec.ts` / `phases.spec.ts` (mock runtime, toy repo) working unchanged.

### 4.5 Runner (`apps/runner`)

**New `checks/suite-jobs.ts` `SuiteJobs`**, a sibling of `PostMergeRuns` (same deps shape: `root`, `logsDir`,
`findRepo`, `checkLaunch`, `prepare`, `services`, `busy`, `send`, `progressSteps`, `signal`, `checkout`, `spawnImpl`,
`now`, `sleep`), plus `suiteLaunch` (below), `dockerOff(): RunDockerOff[]` (= `localRunDockerOff(policy)`) and
`browsersPath`. Wired in `runner.ts` like `this.postMerge` (command `suite.run` at :6083, capability
`SUITE_JOB_CAPABILITY` in the list at :3053, Linux and macOS only where the run-step sandbox exists), its own queue (one
job at a time; independent of the post-merge chain), never takes a shift slot, does not hold a runner restart.

Files per job under `<data>/suite-jobs/<jobId>/`: `started.json` (`{at, remote, commit, attempt}`), `checkout/`,
`plan.json`, `batches/<seq>.json` (a final `SuiteBatchResult` + its tests), `batches/<seq>/` (Playwright output, report,
traces: kept for the tester, removed with the job folder), `tests.json` (every `SuiteTestResult`, all statuses),
`summary.json`, `result.json`. Logs (masked) under `<logs>/suite-jobs/<jobId>/batch-<seq>.log`. Keep the last 10 job
folders (prune like `pruneLogs`); a job folder whose card is done is removed by the next prune.

`run(payload)`:

1. Idempotent per `jobId` like `PostMergeRuns.run`: in flight → join; `result.json` → stored answer; `started.json`
   without `result.json` and `payload.resume !== true` → answer `{status: 'not_run', reasonKind: 'interrupted'}`
   (the server then re-sends with `resume: true`). With `resume: true` the job continues: reuse `checkout/` when its HEAD is
   the recorded commit (else check out again), reuse `plan.json`, skip every batch with a final `batches/<seq>.json`.
2. Wait until idle (`busy()`), write `started.json`, send `started`. Check out (`detachedCheckout`, `fetchSha: true`;
   `commit: null` = branch tip, recorded). Prepare (4.4), sending `preparing`.
3. **Listing** (Playwright suites): write a small reporter `list-reporter.mjs` into the job folder (runner-owned) and run
   `<pm> exec playwright test -c <config> --list --reporter=<job>/list-reporter.mjs` through `suiteLaunch` with
   `SUITE_LIST_OUT=<tmp>/listing.json`. In `onBegin(config, suite)` it writes `{metadata: config.metadata, projects:
   config.projects.map(p => ({name: p.name, dependencies: p.dependencies, teardown: p.teardown})), tests:
   suite.allTests().map(t => ({id, project, file (relative), title: titlePath without file and project, line}))}`.
   `--list` runs no global setup. Validate with a zod schema (caps: 500 projects, 5,000 tests, titles 300 chars).
   The listing is produced by the runner, not by an agent, so it is trusted for the denominator.
4. **Plan** with the pure planner `planSuiteBatches(listing, opts)` in `packages/shared/src/testing/suite-batches.ts`
   (unit-testable on both sides), taken from GWP-381 4.4 with the changes in 7:
   - `closure(p)` = p plus its transitive dependencies; a teardown project belongs to the closure of the project naming it
     and is never a target. Unknown dependency or a cycle → the whole suite becomes one batch (`overBudget`), with a
     note in the summary.
   - `est(p) = tests(p) × msPerTest` (default 6,000 ms; measured averages from the previous job of this repository, kept
     in `<data>/suite-jobs/durations.json`, used when present). `cost(set) = setupMs (120,000) + Σ est over the union of
     closures`.
   - Docker projects: every project whose closure contains a Docker project is `runsIn: 'docker'`; the rest `sandbox`.
   - Walk projects in a stable topological order (depth-first along the dependency forest, siblings in config order).
     A project joins the current batch of its `runsIn` while `cost(batch ∪ closure(p)) ≤ batchTargetMin`; otherwise a
     new batch starts. A project whose own closure is over the target gets its own batch (`overBudget: true`).
   - Every project is a **target exactly once**; dependency re-runs are prerequisites and never counted. Projects with
     zero tests are reported with total 0. Output is deterministic. Unit-tested invariant: the union of targets equals the
     project list and every listed test belongs to exactly one batch's targets.
   - `projects` from the payload (GWP-384) restricts the targets; unselected projects are listed under `excluded`.
   - Docker unavailable (`!payload.allowDocker` or `dockerOff()` not empty): the `docker` batches are not run; their
     tests are `not_run` with reason `not run: no Docker (<why: project switch | computer ceiling | Docker mode none |
     setup not done>)`, and the summary's `notRun` lists them by project. The rest runs (AC3).
   Write `plan.json`, send `planned` (batch count, targets per batch, total tests).
5. **Run batches** in order, one at a time; before each, `waitBetween` (idle wait with `waiting`/`resumed`). For each
   batch: `batch_started`; launch `<pm> exec playwright test -c <config> --project=<p1> --project=<p2> …
   --reporter=line,json --output <batchDir>/test-results` with env `PLAYWRIGHT_JSON_OUTPUT_FILE=<batchDir>/results.json`,
   `AOM_E2E_RESULTS=<batchDir>`, `AOM_TEST_RUN_ID=<job8><seq>` (per-batch database), `CI=1`, and `AOM_TARGET_URL` when the
   card has a `targetUrl`. Timeout = `min(remaining job time, max(suite.timeoutMin ?? 15, ceil(3 × est)))` minutes,
   through `capture(..., { lowPriority: true })`. Then classify:
   - read `results.json`; for each test of the batch's **target** projects: last result `passed` → passed; `skipped` →
     skipped; `failed` → failed; Playwright `timedOut` → timed_out; `interrupted` → timed_out when the batch hit its
     timeout, else not_run; no result → not_run with reason "a dependency failed" when a project in its closure has a
     failed test in this batch, else "did not run". Tests in the report but not in the listing are added.
   - failure `message` = the first error's message + stack head, `stripAnsi` + `redactSecrets`, capped at 1500;
     `logTail` = the last 40 masked lines of the test's stdout/stderr attachments when present.
   - batch status: `passed` (no failed/timed_out/not_run), `failed` (any failed or not_run), `timed_out` (batch timeout),
     `skipped` (every target test skipped), `not_run` (no Docker, or the job timed out before it); a crash (exit ≠ 0 and no
     or unreadable `results.json`) is `failed` with reason `crashed: exit <n>, no report` and every target test `not_run`
     with reason "the batch crashed". **A failed, crashed or timed-out batch never stops later batches** (AC4).
   - write `batches/<seq>.json` atomically, update `durations.json`, send `batch_finished` with the counts so far.
   `kind: 'command'` suites: one batch, the suite's own `cmd` through `suiteLaunch`, junit counts when declared.
6. **Job timeout**: a deadline `started + jobTimeoutMin` (time spent waiting for an idle workstation does not count,
   as in post-merge). When it passes, the running batch is aborted (its partial `results.json` is still read when present),
   later batches become `not_run` with reason "the job timed out after <n> min", status `timed_out`, verdict `incomplete`.
   Partial results are kept and reported (AC5).
7. Write `tests.json` (all tests), `summary.json`, and answer `SuiteJobResult` with the non-passed tests only (≤ 500,
   failures first, then timed_out, then not_run grouped by reason) and `resultsSha256` of `tests.json`. Remove
   `checkout/` (as `co.cleanup()`), keep the rest of the job folder for the tester.
8. Runner start: `sweepLeftCheckouts` equivalent for `suite-jobs` (removes `checkout/` of a job with `started.json` and no
   `result.json`), but keeps `batches/` so a resume can skip them.

**`suiteLaunch` (`RunsManager.suiteLaunch`, new, next to `checkLaunch`)**:

- `runsIn: 'sandbox'`: `checkLaunch({ key, worktree: checkout, argv, network: 'host', testRoot: true, runId,
  extraEnv })`. Host network so the declared test services (Postgres, Mailpit, hosted build) and the harness's own
  loopback ports work exactly as on the host; `/tmp` is the launch's private tmp, so `AOM_E2E_DIR` defaults stay inside it.
  The sandbox profile masks credential folders and the runner's data dir; the scrubbed env carries no `AOM_*` and no
  runner credentials. Offline package env as for every check.
- `runsIn: 'docker'`: only when `allowDocker && dockerOff().length === 0`; then like a Docker run step: no bwrap,
  `scrubbedEnv()` (no runner credentials, no `AOM_*`), registered toolchains on PATH, `PLAYWRIGHT_BROWSERS_PATH`, its own
  tmp dir `<agentTmpRoot>/aom-suite-<key>` passed as `TMPDIR`, removed afterwards. It is the existing "outside the
  sandbox: Docker" rule, not a new opening.
- Neither path calls `sandboxFor`/`ensureSandbox` (the agent sandbox). A unit test asserts it (spy on both).
- When the run-step sandbox is unavailable, the run-step rule applies as for every check (`sandboxKind`: refuse unless
  the runner config allows unsandboxed runs).

**Tester shift** (`shifts/supervisor.ts`): for a tester on a suite card with `brief.suiteJob`:

- copy `<data>/suite-jobs/<jobId>/{summary.json,tests.json}` and, for failed tests only, their Playwright
  `error-context.md` and screenshots (not traces; cap 50 MB) into `<sandbox.tmp>/suite-results/`; set
  `AOM_SUITE_RESULTS` to it. If the local folder is gone (another workstation, pruned), fetch the server copy with rpc
  `suite.job.get {jobId}` (answers `summary` + `failures`) and write the same two files. Check `resultsSha256` when the
  local file is used.
- do **not** start a suite run; `startRegressionUnits` stays as is.
- `aom test pass` (the `passProblem` hook at :6529): refused unless `suiteJob.verdict === 'passed'`; the text names the
  verdict and counts. The pass note gets the job's `notRun` lines appended (for example "not run: no Docker").
- `aom test fail`: refused while a failed or timed_out test of `tests.json` is named neither in a `Test: <file> >
  <title>` line of a `Bug:` section nor in a `Not filed: <file> > <title>: <reason>` line. The runner appends a
  "Suite job" block (commit, counts per status, per-batch status, not-run reasons) to the note.

**Prompt** (`packages/shared/src/prompt/shift-prompt.ts` and the tester text in `roles/builtin.ts:133`): when the brief
has `suiteJob`, the suite-card paragraph becomes: "The runner has already run the end-to-end suite on commit <sha> in a
test copy outside your sandbox (job <id>): <counts>; per batch: …; not run: …. The results are in `$AOM_SUITE_RESULTS`
(`summary.json`, `tests.json`: suite, project, file, title, status, duration, message, log tail). Do not run the suite
again. Read the failures, group them into distinct product bugs and report once with `aom test fail` (one `Bug:` section
per bug with its `Test:` lines; `Not filed:` lines for test-side causes, with the reason), or `aom test pass` when the job
passed." The Target-commit rule stays for runs with a `targetUrl`. Without `suiteJob` the old paragraph stays.

### 4.6 The overall job timeout

- Default **240 minutes** of running time (`SUITE_JOB_TIMEOUT_MIN_DEFAULT`, server config
  `AOM_SUITE_JOB_TIMEOUT_MINUTES`, 30 to 1440). Reasoning: the full GWP suite is expected at 1.5 to 2.5 h on a desktop
  workstation (2.2); 240 gives about 1.6× head-room and still ends a hung job the same working day.
- Each batch also has its own timeout (4.5 step 5), so one hung batch costs at most `3 × est` (normally 15 to 60 min)
  and the rest still runs.
- The server's deadline adds the delivery window, the idle-wait cap and 15 min slack; past it the job is **lost** and is
  resumed (at most twice) or ends `lost` / `incomplete`. A timed-out or lost job is never `passed`.
- Documented in `docs/RUNNER.md` (new section "Regression suite jobs") and the help article.

### 4.7 Web (`apps/web`)

- `api/queries/projects.ts`: `useSuiteRuns(projectId)` → `GET /projects/:id/suite-runs`, `refetchInterval` 15 s while
  any job is `waiting`/`running`, else off; `useRunFullSuite` invalidates it on success.
- `components/FullSuitePanel.tsx`: a "Latest runs" list under the run button (`data-testid="suite-run-<ref>"`): card
  ref, commit (short), status badge (Waiting / Running / Passed / Failed / Timed out / Incomplete / Lost / Cancelled),
  while running "batch <seq> of <n>: <targets>" and counts so far; when final: counts per status, wall time, a
  per-batch table (seq, targets, runs in sandbox/Docker, status, duration, reason) and the not-run list ("deploy-setup,
  …: not run: no Docker"). Replace the "10 to 20 minutes … for a tester" text with: "The runner runs the suite in batches
  on a test copy of the commit, outside the agents' sandbox; a tester then reads the results and files bug cards."
- The card page of a suite card shows the same block (reuse the component; optional if the card page has no suitable
  slot, the AC is met by the panel).
- Help: `apps/web/src/help/articles/testing-and-finalization.md#full-suite` updated (job, batches, timeout, Docker,
  results, tester reads them); regenerate the assistant pack (`pnpm --filter @aom/server assistant:pack`).

## 5. Acceptance criteria → design

| AC | How | Tests |
|---|---|---|
| Starting a regression launches a runner job in a test copy outside the agent sandbox; no tester shift runs the suite | `suiteJobPass` for every suite card (all routes), `suite.run` in a detached checkout under `<data>/suite-jobs/<id>/checkout`; `suiteLaunch` never uses `sandboxFor`/`ensureSandbox`; the dispatch gate holds the tester until the job is final; the tester prompt says the suite was run | server DB: each route (manual, phase follow-up, regression loop requeue, finalize) creates a job and the card is not claimable until the job is final. runner: `SuiteJobs` with fake checkout/launch; spy that `sandboxFor`/`ensureSandbox` are not called |
| On the GWP UAT commit every E2E project runs to the end; all ~799 tests accounted for; not cut off at 11 to 15 min | No shift and no per-command cap involved; batches with their own timeouts under a 240-min job timeout; planner invariant (every test in exactly one target batch); summary counts `passed+failed+skipped+notRun+timedOut = total` | shared: planner and aggregation invariants on a fixture listing shaped like GWP's config (chains, teardown, Docker projects). Manual: test plan 1 |
| Docker services/journeys run with Docker within the ceiling; without Docker 'not run: no Docker', rest runs | `runsIn: 'docker'` batches only when `allowDocker` and `localRunDockerOff` empty, launched like Docker run steps; otherwise their tests `not_run` with the reason | runner: dockerOff `['ceiling']` → docker batches not launched, reason text, other batches run; allowed → launched with `runsIn: 'docker'` launch path |
| A failing or crashing batch does not stop the rest; summary shows each batch | per-batch loop, crash → `failed` with reason, next batch runs | runner: batch 1 exits 1 with no report, batch 2 passes → both in summary, batch 2 ran |
| Job over the overall timeout ends 'timed out' with partial results, never passed | job deadline (4.5 step 6), `verdict: 'incomplete'`, server re-checks the verdict, runner refuses `aom test pass` | runner: fake clock passes the deadline mid-batch-2 → status `timed_out`, batch 1 results kept, batch 3 `not_run`. server: a `done`+`passed` claim with not-run tests is stored as `incomplete` |
| When the job finishes a tester shift starts with the results and files bugs without rerunning | dispatch gate opens on a final job; brief `suiteJob`; results copied to `$AOM_SUITE_RESULTS`; prompt forbids rerun; `aom test fail` coverage rule; existing `suiteOutcomeEvents` files the bugs | server: card claimable after `SuiteJobFinished`, brief carries `suiteJob`; runner supervisor: files copied, env set, pass refused on failed verdict, fail refused when a failed test is unaccounted for |
| Owner sees progress (current batch, counts) and the final summary in the full-suite view | `suite.progress` → `SuiteJobProgress` → `suite_jobs.progress`; `GET /projects/:id/suite-runs`; FullSuitePanel list | web: FullSuitePanel renders running (batch n of m, counts) and final (per-batch table, not-run list); server: route returns the projection |
| Failure messages and logs redacted like CI logs | every message, log tail and log file through `stripAnsi(redactSecrets(...))` (`maskCiLog`) before it is written or sent | runner: a seeded secret in a failure message and a log line never appears in `tests.json`, the result or the log file |

Requirement 8 (lost job resumed or restarted, never passed): `interrupted` answer or deadline sweep → re-dispatch
with `resume: true` (skips finished batches) up to 3 attempts, then `lost`/`incomplete`. Tests: server state machine
(interrupted → requeued → done; three losses → lost); runner resume skips batches that have `batches/<seq>.json`.

## 6. Differences from GWP-381's approved design (this card wins)

| GWP-381 | GWP-383 | Why |
|---|---|---|
| The tester runs the batches in its shift (`aom suite list/plan/next/record`), several shifts per card, `suite_batches` state across shifts, `ClaimReleased suite_batches_pending`, idle-shift guard | One runner job runs every batch; the tester shift starts once, after the job, and only reads | Card requirement 1 and 6 |
| Per-command cap raised for suite shifts (`AOM_SUITE_BATCH_COMMAND_MINUTES`, `BASH_MAX_TIMEOUT_MS`) | No change to any agent limit; the job has its own overall timeout (`AOM_SUITE_JOB_TIMEOUT_MINUTES`, 240) and per-batch timeouts | Card requirement 2; agent shifts keep their limits |
| Listing produced in the agent sandbox (trust mitigated by "denominator only grows") | Listing produced by the runner itself | Runner job; trusted |
| Docker and local-approval projects go to a DevOps request batch; storage-vault/approval-passkey stay "not covered" (R1) | Docker batches run in the job when Docker is allowed by the project and the computer's ceiling, else "not run: no Docker"; storage-vault and approval-passkey run in the job (no `AOM_SHIFT_*` there) | Card requirement 3; removes R1 |
| A killed batch is split once, then `not_covered` | A timed-out or crashed batch is recorded as such and the job goes on; no split/retry inside a job (a lost job is resumed instead) | Batches are bounded by their own timeout; simpler; card requirement 4 |
| Batch budget = 0.66 × command cap | Batch target `AOM_SUITE_JOB_BATCH_MINUTES` (20), sequential batches, niced, yields while the workstation is busy | The ceiling here is CPU/memory/Docker on the workstation, not a command cap |
| `suite_runs` + `suite_batches` + `suite_project_durations` tables, five events | One `suite_jobs` table (summary + non-passed tests), five job events; measured durations kept on the runner | Batches live inside one job |
| Server-side planner | Planner in `packages/shared` (pure), run by the runner | The runner has the listing; the server never reads repositories |
| Coverage table for the phase follow-up's BA report (`followups_report`) | Not in this card: the follow-up verdict keeps working through `suiteOutcomeEvents`; the job summary is appended to the stored note | Scope; a follow-up can render `suite_jobs.summary` later |
| Only phase follow-ups and the manual card were batched | Every suite card (all routes) gets a job when a capable workstation exists | Card requirement 1 and the constraint to keep every route |
| Test copy = the tester's card worktree | A detached checkout under the runner's data dir (the post-merge "test copy"); a run environment ("test copy" in the product UI) is not used, because the suite starts its own server, database and mock runner (ledger 2f91b9d0) | Card constraint "disposable test copy, never a card's working tree" |

## 7. Risks

| Risk | Mitigation |
|---|---|
| The E2E harness has never run in the run-step sandbox (nested mock runner, Chromium, bwrap inside bwrap for the mock runner's own checks) and may show its own noise | Host network and a private writable `/tmp` remove the traps GWP-102 found. Test plan 1 compares with the outside-sandbox baseline. If sandbox-only failures remain, GWP-385's CI comparison lists them as "sandbox only"; the fallback (run every batch like a Docker batch, under the same owner switches) is a one-line change in `suiteLaunch` and is noted in `docs/RUNNER.md` |
| Docker journeys leave containers when a batch is killed | The spec's own teardown project runs in the same batch; after a Docker batch times out the runner runs `docker ps --filter label=…` only for containers the suite labels; otherwise note in the summary. Out of scope to label the suite's containers (e2e change) |
| A 2 to 4 h job slows the workstation | One job at a time, niced, yields while busy (handoff checks, CI, every shift slot taken), `workers: 1` |
| Runner auto-update restart mid-job | Resume with `resume: true` skips finished batches; at most 3 attempts |
| Mixed versions (new server, old runner) | No job without the capability; the card runs the old way with a note |
| Results folder gone before the tester shift (pruned, other workstation) | Card pinned to the job's workstation; rpc `suite.job.get` fallback from the server's copy |
| Test durations unknown on the first job | 6 s per test default, measured per project afterwards; an over-target batch only costs time, never coverage |
| `metadata.dockerProjects` not added by the tester | Docker projects then run in the sandbox and fail on the missing daemon; the batch status and messages show it. The E2E change is recorded (8.3) |

## 8. Build notes

### 8.1 Files to change

| Area | File | Change |
|---|---|---|
| shared | `src/testing/suite-job.ts` (new), `src/testing/suite-batches.ts` (new), index | schemas, constants, `suiteJobVerdict`, `planSuiteBatches`, `classifyPlaywrightReport` (pure) |
| shared | `src/runs/integration.ts` | `prepareCmd?`, `dockerProjects?` on e2e suites, validation |
| shared | `src/protocol/runner.ts` | `suite.run`, `suite.cancel`, `suite.progress`, rpc `suite.job.get`, brief `suiteJob` |
| shared | `src/events/testing.ts` | the five `SuiteJob*` events |
| shared | `src/prompt/shift-prompt.ts`, `src/roles/builtin.ts` | tester text with `suiteJob` |
| server | `migrations/3057_suite_jobs.sql`, `projections/testing.ts`, `projections/index.ts` | table and projection |
| server | `commands/suite-jobs.ts` (new) | pass, dispatch, progress, result, sweep, lost/resume, list |
| server | `dispatcher/*` (loop) and `dispatcher/candidates.ts` | call the pass; the claim gate |
| server | `runner-gateway/handlers.ts`, `runner-gateway/brief.ts` | result/progress/rpc routing; brief field |
| server | `routes/projects.ts`, config | `GET /projects/:id/suite-runs`; the two settings |
| server | `commands/shifts.ts` / `testing.ts` | job summary appended to the stored note |
| runner | `checks/suite-jobs.ts` (new), `runs/manager.ts` (`suiteLaunch`), `runner.ts` (wiring, capability, startup sweep) | the job |
| runner | `shifts/supervisor.ts` | results copy, env, pass/fail guards |
| web | `api/queries/projects.ts`, `components/FullSuitePanel.tsx` | progress and summary |
| docs | `docs/RUNNER.md`, `docs/SELF-HOSTING.md`, help article + assistant pack | job, timeout, Docker, results |

### 8.2 Tests (unit only; no E2E run by the builder)

- shared (vitest): planner (chains kept together, teardown, unknown dependency, Docker closure, over-target, determinism,
  every test in exactly one target batch); classifier (passed, failed, timedOut, interrupted with and without a batch
  timeout, no result + failed dependency, unlisted test added); `suiteJobVerdict`; schema caps.
- runner (vitest): `SuiteJobs` with fake checkout/launch/clock: crash then pass; timeout with partial results; Docker
  off → not run; redaction of a seeded secret; idempotency, interrupted answer and resume skipping finished batches; no
  call to `sandboxFor`/`ensureSandbox`; supervisor guards and the results copy.
- server (vitest, test DB): job created per route; claim gate; progress projection; result → claimable + brief;
  interrupted → requeued → done; three losses → lost and never passed; stale sweep; route output.
- web (vitest + testing-library): FullSuitePanel running and final states.

Leave for the tester / manual: test plan 1 (GWP UAT commit on a workstation with Docker: every project to the end,
wall time and per-batch results, tester shift files cards without rerunning) and 2 (a workstation without Docker or with
`ceiling.docker` off: the "not run: no Docker" list).

### 8.3 Not for the builder

- `e2e/playwright.config.ts`: add `dockerProjects: DOCKER_PROJECTS` to `metadata` (always, not only under
  `AOM_E2E_NO_DOCKER`). Recorded with `aom e2e-change` for the tester.
- `e2e/README.md` steps 6, 6a and 9: suite cards are run by the runner job; the tester reads `$AOM_SUITE_RESULTS`.
  Tester/docs task (it is under `e2e/**`).
- GWP-384 fills `projects`, `dockerProjects`, `excluded` from the owner's scope and decides whether unit suites move into
  the job. GWP-385 reads `suite_jobs.failures` (one schema, `SuiteTestResultSchema`) to compare with CI.
