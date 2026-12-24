# GWP-593 Merge check 3/5: agents run named test files of their card through the service

Design report. Part of 2.0, owner's "Card 69", section 3 of 5. Depends on GWP-591 (merge-check service and sealed test
box), **which has landed** (`508eebbc5`). **The owner approves this design before the build.**

## 0. Revision after GWP-591 landed (read first, builder)

The first version of this design was written before GWP-591 existed. Its assumptions (section 6) were checked against
the landed code on 2026-12-24: `packages/shared/src/runs/merge-check.ts`, `apps/runner/src/merge-check/*.ts`
(`service.ts`, `store.ts`, `job.ts`, `merge.ts`, `client.ts`), `apps/runner/src/cli.ts` (`merge-check run`),
`apps/runner/src/runner.ts` (capabilities, command switch) and the GWP-591 report
(`docs/investigations/GWP-591-merge-check-1-5-merge-check-service-and-sealed-tes.md`).

| # | Holds? | What the landed code does | What changes in this design |
|---|---|---|---|
| A1 job contract | **No, in part** | `MergeCheckJob` takes `purpose` (`merge`/`request`/`baseline`), `repo`, `base {branch, commit}` (the **submitter** gives the commit; the service does not fetch the newest tip), `merges [{ref, branch, commit}]` and `tests [{suite: IntegrationSuite, files?}]`, where `files` are **relative to the suite folder**. The service builds the argv itself (`job.ts` `testArgv` → `withFiles(suite.handoffCmd, files)`, refuses a suite without `{files}` and files outside the suite folder). The result is **per suite** (`MergeCheckSuiteResult`: outcome, counts, `failing[]`, `outputTail`, `log` name, `files`), plus `tested {base, merges, commit, tree}` and `conflict` as its own status. Full logs come from `GET /v1/jobs/:id/logs/:name`. | 4.3/4.4: the server sends the resolved suite and the files relative to it, never an argv. The shared `filesArgv` extraction and the "keep `handoffUnitRuns` byte-identical" step are **dropped** (one argv builder already exists: `withFiles`, used by both). The runner resolves the base commit (4.2b). The result is per suite, not per file (4.4). This card adds a small pre-check in `job.ts` so a named file missing after the merge is `could_not_run`, not a vague failure (4.3b). |
| A2 queue classes | **No** | `JobStore.queued()` is strict FIFO by `seq`; one worker (`working` flag), no concurrency setting, no priorities. The purpose `request` already exists in the schema but is not read anywhere. | 4.3b: this card orders the queue by class in the store (`merge`, `baseline` before `request`; `seq` inside a class). There is no `agentConcurrency`: the service runs one job at a time, so at most one request job runs per workstation by construction. A request job gets a short job limit (`jobMinutes`, 20) so a merge job behind it waits at most that long. The class is `request` (the landed name), not `agent`. |
| A3 dispatch | **No** | GWP-591 has no server dispatch and no runner command for the service: only `MergeCheckClient` (runner side), the doctor probe and the hidden `merge-check run --job <file>`. Post-merge still uses `postmerge.run` → `applyCommandResult` (`handlers.ts:1090`) and `postmerge.progress` (`handlers.ts:650`). GWP-592 (the merge queue) is still in design. | Option B stands. This card adds its own runner command `testrun.request` (plus `testrun.progress` and `testrun.cancel`) on exactly the post-merge pattern; the runner submits through `MergeCheckClient` (4.2b). If GWP-592 lands a generic merge-check job command first, use it with `purpose: 'request'` instead of adding a second one. |
| A4 same box | Yes | `job.ts` runs every purpose through the same `deps.launch` box; `purpose` is not read in `merge-check/`. | None. Do not add a per-purpose branch to the box. |
| A5 local branches | Yes | The service uses the runner's clone (`findRepo` → `localPath`); `mergeOnto` checks `hasCommit` in that clone before fetching. Card worktrees share that clone's object store, so the committed, unpushed card head is found. | None. A test proves that a commit made only in a card worktree passes `hasCommit` in the clone. |
| A6 switch and capability | **No** | No project "merge check on/off" setting exists (GWP-594 owns it). `MERGE_CHECK_CAPABILITY = 'merge-check:1'` is defined but **not announced** by the runner. | 4.3 step 3: the runner announces `agent-test-run:1`; the runner checks `client.health()` before forwarding a request and refuses with the service's own reason when it is unavailable. Until GWP-594 adds the setting, the service counts as on wherever the capability is announced. One function `testServiceOn(...)` on the server holds this rule so GWP-594 extends it in one place. 4.6: a test whose newest run at the head ended `not_run`/`unavailable` counts as not runnable. |
| A7 redaction | Yes | `runUnitSuite` (`checks/suite-run.ts`) redacts the log, the tail and the messages with `redactSecrets`. The service is a separate process and does not load the runner's registered secrets, so it redacts only the common secret shapes. | The runner redacts again before upload with its registered secrets: **required**, not optional (4.2b). |

Everything not named above stands as first designed. The rest of this report is the full design with these changes
applied (changed parts are marked **(rev)**).

The builder still confirms every other file and symbol named here against `development` before changing it (the
first version's checkout was stale). Confirmed during this review: `cardE2eChangeRpc` (`apps/server/src/commands/e2e-changes.ts:115`),
`baFinalizeEvents` (`apps/server/src/commands/ba-finalize.ts:96`), `requirementGapTitle`
(`packages/shared/src/cards/requirement-checklist.ts:113`), `questionWait` (`apps/runner/src/aom/aom-cli.ts:475`),
`handoffUnitRuns`/`withFiles` (`apps/runner/src/checks/units.ts:29/83`), `CommandPayloadSchemas`
(`packages/shared/src/protocol/runner.ts:1755`). `isTestFilePath` does not exist yet (new in this card).

## 1. The question

During a shift an agent must be able to run named test files of **its own card** through the merge-check service (GWP-591): its card branch merged onto the newest working branch, in the same sealed box and under the same limits, without jumping the merge queue. The result (pass/fail, failing tests, redacted log, duration, tested commit) is proof on the card and goes back to the agent in the same shift. The agents' instructions must tell them to use it rather than ask the owner, and the "would finish without" Desk item (requirement gap) must no longer name a test the service can run.

## 2. Findings

1. **Identity is already bound to the shift.** The `aom` CLI posts to the runner IPC with the shift token. The runner's supervisor routes the call and forwards it to the server as `rpc.request` with its own `shiftId`. The server loads the shift and gets the card from `shift.card_id`. So "own card, own repository" is enforced by **never accepting a card or repository from the agent**: the CLI has no `--card`/`--repo`, and the RPC schema is strict.
2. **A safe way to run named files already exists, and the service already uses it (rev).** Confirmed unit suites may carry `handoffCmd`, an owner-confirmed argv with `{files}` as an argument of its own. `withFiles` puts the paths in its place, one argument each, `-name` written as `./-name`, never through a shell. `handoffUnitRuns` (builder handoff check) and the service's `testArgv` (`merge-check/job.ts`) both call it. A request job only names a confirmed suite and files inside its folder; the service builds the command line. The agent never supplies one.
3. **Server-queued runner jobs already exist.** Post-merge runs are queued on the server (`queuePostMergeRun`), dispatched (`enqueueRunnerCommand` `postmerge.run`), run by the runner and recorded by `applyPostMergeRunResult` via `RunnerHandlers.applyCommandResult`, with progress through `postmerge.progress`. GWP-591 did not add a server path to the service (rev); this card adds one on the same pattern.
4. **A per-card agent request with checks already exists.** `aom e2e-change` → `cardE2eChangeRpc` (`pathProblem`, caps, `withAppendTx`, `cardMessage`) is the model for the server side.
5. **The "Tests" boundary sends agents to the owner.** `packages/shared/src/prompt/instructions.ts` (`BOUNDARIES`) says "run unit tests only … name in your handoff the suites you left for the testers". There is no path for a test the sandbox cannot run (nested bubblewrap, Unix sockets, a throw-away Postgres, the real agent CLIs), so agents ask the owner or DevOps.
6. **"Would finish without" is the requirement-gap Desk item.** At finalize, `missingRequired` finds required checklist items not met, and the `requirement_gap` Desk item ("… would finish without: <requirement>", `requirementGapTitle`) opens with "Finish anyway / keep open", on both the BA's `baFinalizeEvents` and the owner's `requestFinalize`. Nothing stops a gap from being "test X was not run".

## 3. Options compared

| | A. Runner-local | **B. Server-mediated (recommended)** | C. Extend `aom e2e-change` |
|---|---|---|---|
| Flow | Supervisor validates and submits straight to the local service, then reports the result | CLI → runner (path checks, service health) → server (card, repo, suite mapping, limits, event) → runner command → service → result → server (proof) → CLI polls | Reuse the e2e-change record |
| Own card / repo | From the shift on the runner | From `shift.card_id` on the server (trusted) | Same as B |
| Suite resolution | Runner must ask the server for suites anyway | Server owns the confirmed suites | n/a |
| Proof survives the end of the shift | Lost if the shift ends before the report | The server owns the record; the result lands after the shift ended | n/a |
| Fit | Second path beside the coming server queue (GWP-592) | Same as post-merge today | Different meaning (a spec change for the tester) |

**Recommendation: B** (unchanged).

## 4. Design

### 4.1 Agent command

```
aom test run <file> [<file>...] [--wait <dur>] [--no-wait]
aom test run --status [<run id>]
```

- `<file>`: a path relative to the repository root as the agent sees it in the worktree. 1 to 20 files (`AGENT_TEST_FILES_MAX = 20`).
- The command tests the **committed** head of the card branch. If `git status --porcelain` shows changes to a named file, the CLI warns that it tests the committed version and still sends the request.
- Default: wait up to `min(20m, shift time left − 5m)` and poll every 15 s, in the style of `questionWait`. Print the result and exit 0 when it passed, 1 when it failed, conflicted or gave no verdict. `--no-wait` prints the run id and returns.
- Wait runs out: print "still queued (place N) / running; the result will appear on the card; check with `aom test run --status <id>`" and exit 0.
- `--status` without an id lists this card's last 5 runs; with an id it prints that run in full.
- `--card`, `--repo`, `--cmd`, `--suite` or any other flag: `UsageError`.
- In `apps/runner/src/aom/aom-cli.ts` under the existing `test` verb (next to `pass|fail|suite`); usage text; the shift prompt's commands list (`packages/shared/src/prompt/commands.ts`) for the card roles.

Output (CLI and thread, the same text, from shared `agentTestRunText`) **(rev: per suite)**:

```
Test run T-<short id>: FAILED
  unit (apps/runner): FAILED, 2 failed, 9 passed, 1m 52s
    files: test/foo.test.ts, test/bar.test.ts
    - foo > refuses a path outside the repo: expected 'refused' ...
Tested: development 1a2b3c4 + card guildwise/gwp-593-… 5d6e7f8 (merge 9a8b7c6), in the sealed test box
Queued 0m 40s, ran 2m 10s. Log: on the card (Testing > Test runs).
```

### 4.2 Runner

#### 4.2a IPC methods `test.files` and `test.files.status`

The supervisor's IPC router (`apps/runner/src/shifts/supervisor.ts`, where `env.*`/`test.suite` go to `testerRpc`) gets a branch to `apps/runner/src/checks/agent-test-run.ts`:

1. **Shift kind.** Only a card shift with a card and a repository. A BA task, CEO or DevOps shift, a discovery turn and a read-only scan are refused ("only a card shift can run its card's tests"). Not added to `SCAN_RPC_ALLOWED` nor `insideBoxRpc`.
2. **Head.** The worktree `HEAD` when the shift has a worktree on the card branch, else the card branch tip from the runner's branch ledger; with neither: "this card has no branch yet".
3. **Path checks** against the tree at the head (`git ls-tree -z <head> -- <path>`), never the file system: normalised POSIX, relative, no `..`, not absolute, no NUL or control characters, no leading `-`, ≤ 300 characters; a regular file (100644/100755; symlink, submodule or missing refused); `isTestFilePath(path)` (4.4). Every refused path is named with its reason; nothing is sent when any is refused.
4. **Service health (rev, A6).** `new MergeCheckClient(mergeCheckSocket(dataDir), 5_000).health()`: no answer or `unavailable` not null → refuse with "the test service is not available on this workstation: <reason>". Nothing is queued.
5. Forward to the server as `test.files.request {files, headSha}`. `test.files.status {runId?}` is forwarded as is.

#### 4.2b Runner command `testrun.request` (rev, A1/A3/A7)

New in `packages/shared/src/protocol/runner.ts` `CommandPayloadSchemas`: `testrun.request` and `testrun.cancel`; new runner→server message `testrun.progress`. Handled in `runner.ts`'s command switch next to `postmerge.run` (`runner.ts:6888`), by `AgentTestRuns` in `checks/agent-test-run.ts`:

`testrun.request` payload: `{runId (uuid), projectId, projectKey, repo {id, name, remoteUrlNormalized}, baseBranch, card {ref, branch, commit: headSha}, tests: [{suite: IntegrationSuite, files: string[]}], testServices, projectPath?, jobMinutes}`.

1. **Base commit:** the service needs `base.commit`. In the runner's clone (`findRepo`), `git fetch origin <baseBranch>` (the runner's own git, outside any box), then `rev-parse refs/remotes/origin/<baseBranch>`. A fetch failure is answered `not_run` / `checkout` with the reason; it never tests an old base silently.
2. Build `MergeCheckJob {jobId: runId, purpose: 'request', base, merges: [card], tests, testServices, projectPath, jobMinutes}` and `MergeCheckClient.submit`. `jobId = runId` makes it idempotent: a command delivered again after a runner restart attaches to the same job.
3. Long-poll `client.get(jobId, 25_000)`; on each change of `state`/`position` send `testrun.progress {runId, state, position}`.
4. When done: for each suite with a `log` name, read `GET /v1/jobs/:id/logs/:name`, **redact again with the runner's `redactSecrets`** (it has the registered secrets the service process does not), cap it, and return it in the result for the attachment. Also redact `outputTail` and failing messages again.
5. `done(true, {result: MergeCheckResult, logs: [{suite, text}]})` → server `applyCommandResult`.

`testrun.cancel {runId}` → `client.cancel(runId)`.

### 4.3 Server: request, dispatch, result

New file `apps/server/src/commands/agent-test-runs.ts`, wired in `RunnerHandlers.rpc` next to `cardE2eChangeRpc`:

`agentTestRunRequestRpc(ctx, shift, params)`:
1. Strict zod (`AgentTestRunRequestSchema.strict()`): unknown keys such as `card` or `repo` are refused.
2. Card = `shift.card_id`; the shift must be live and own the claim; repository = the card repo (`card-repo.ts`). No repository → refused.
3. **Service on (rev, A6):** `testServiceOn(ctx, projectId, workstationId)` = the shift's workstation announces `AGENT_TEST_RUN_CAPABILITY` (`agent-test-run:1`). GWP-594 adds the project switch to this one function. Off → "the test service is not available here (<reason>)", and 4.6 does not apply.
4. **Suite mapping (rev, A1):** `suiteForTestFile(units, repoId, path)` (shared) maps each file to the deepest **confirmed `unit` suite of that repository whose `handoffCmd` has a `{files}` argument** and whose `cwd` contains it, and returns the path **relative to that suite's folder**. No such suite → the request is refused: "no confirmed suite can run <file> (end-to-end specs and integration suites need the test environment: the tester runs those)". Files are grouped into one `{suite, files}` test per suite. No argv is built on the server.
5. **Limits:** 1 open (queued or running) run per card (a second request names the open run); 30 runs per card per day (`AGENT_TEST_RUNS_PER_DAY`); 20 files.
6. In one `withAppendTx`: append `CardTestRunRequested`, post a short thread line, `enqueueRunnerCommand('testrun.request', …)` to **the shift's workstation** (the card branch exists only there), with `jobMinutes: AGENT_TEST_RUN_JOB_MINUTES` (20).
7. Reply `{runId, state: 'queued'}`.

`agentTestRunStatusRpc(ctx, shift, {runId?})`: reads the projection **only for `shift.card_id`**; another card's run id answers "unknown run".

`applyAgentTestRunResult` (from `applyCommandResult`, branch `cmd?.type === 'testrun.request'`, like `applyPostMergeRunResult`): stores each log as a card attachment through the existing attachment path, appends `CardTestRunFinished`, posts the result text (4.1) as a thread message from the runner actor (the visible proof). `applyAgentTestRunProgress` (from the message switch, like `postmerge.progress`) appends `CardTestRunProgress` (state, place). An `ok:false` command result (the workstation could not take it) finishes the run `error` with the reason.

#### 4.3b Service changes (rev, A1/A2)

Small, in `apps/runner/src/merge-check/`:

- **Queue order (`store.ts`):** `queued()` sorts by class first, then `seq`: `merge` and `baseline` (class 0) before `request` (class 1). Put the rule in one exported `queueOrder` so GWP-592 can see and keep it. The view's `position` follows the same order. A running request job is not stopped when a merge job arrives; its 20-minute job limit bounds the wait. With one worker, at most one request job runs per workstation.
- **Missing named files (`job.ts`):** after the merge and before prepare, for each test with `files`, `lstat` each `join(checkout, suite.cwd, file)`; a missing path or a non-regular file makes that suite `could_not_run` with "named test file not in the merged checkout: <file>" (never a pass, never a vague failure). Applies to every purpose.
- No change to the box (A4) and no new limit settings.

**Queue order (does not jump the merge queue):** merge and baseline jobs always start before a waiting request job. A request result is proof, never a merge-check result or gate.

**Lifecycle:** a queued run is cancelled (`testrun.cancel`, `CardTestRunFinished{status:'cancelled'}`) when the card is finished, cancelled or moved to another workstation. After a service restart the job re-runs with the same id (GWP-591 resume). The end of the shift cancels nothing.

### 4.4 Shared (`packages/shared`)

- `src/runs/agent-test-run.ts` (export from `runs/index.ts`):
  - `AgentTestRunRequestSchema` (strict: `files: string[1..20]`, `headSha: /^[0-9a-f]{40}$/`), `AgentTestRunStatusSchema`, `AGENT_TEST_FILES_MAX`, `AGENT_TEST_RUNS_PER_DAY`, `AGENT_TEST_RUN_JOB_MINUTES`, `AGENT_TEST_RUN_CAPABILITY = 'agent-test-run:1'`.
  - `AgentTestRunStatus = 'queued' | 'running' | 'passed' | 'failed' | 'conflict' | 'no_verdict' | 'error' | 'cancelled'` **(rev)**: `passed`/`failed`/`conflict`/`no_verdict` come from the landed `mergeCheckVerdict(result)`; `cancelled` from the job status; `error` when the workstation could not take the command.
  - **(rev)** `AgentTestRunResult`: `{runId, status, reason?, suites: MergeCheckSuiteResult[] (per suite, with its files), tested: MergeCheckTested | null, conflict, queuedMs, durationMs, logAttachmentIds: Record<suite, id>}`. No per-file status: the service reports per suite.
  - `isTestFilePath(p)`: `*.test.*`, `*.spec.*` with `[cm]?[jt]sx?`; files with those extensions under `test/`, `tests/`, `__tests__/`; `*Tests.cs`/`*Test.cs`; `test_*.py`/`*_test.py`; `*_test.go`. Folders and globs are not test files.
  - `suiteForTestFile(units, repoId, path)` → `{suite, rel} | {problem}`.
  - `agentTestRunText(result)` (4.1).
  - **(rev)** no `filesArgv`: `withFiles` stays where it is.
- Events (`src/events/testing.ts`): `CardTestRunRequested`, `CardTestRunProgress`, `CardTestRunFinished`.
- DTO (`src/api/testing.ts`): `CardTestingDto.agentRuns: AgentTestRunDto[]` (last 20, newest first).
- Protocol (`src/protocol/runner.ts`) **(rev)**: commands `testrun.request`, `testrun.cancel`; message `testrun.progress`; the capability constant.
- Requirement checklist (`src/cards/requirement-checklist.ts`): `ChecklistItem.tests?: string[]` (≤ 10 paths) and `gapTestProblems` (4.6).

### 4.5 Data

Migration (next free number): table `card_test_runs` (`id uuid pk`, `card_id`, `project_id`, `repo_id`, `shift_id`, `agent_id`, `workstation_id`, `files jsonb`, `status text`, `place int null`, `head_sha`, `base_sha null`, `tested_sha null`, `requested_at`, `started_at null`, `finished_at null`, `duration_ms null`, `result jsonb null`, `log_attachment_ids jsonb null`). Indexes `(card_id, requested_at desc)` and a partial index on open rows. Fed by the three events; added to the projection rebuild list like the other card projections.

### 4.6 "Would finish without" never names a runnable test

1. **Tests a gap names:** `item.tests` plus test-file paths found in the item text and evidence (`extractTestPaths`: tokens passing `isTestFilePath`).
2. **Runnable** = `testServiceOn` for the card's workstation, `suiteForTestFile` maps the path, and **(rev)** the newest run at the head did not end `not_run` with `reasonKind: 'unavailable'`. `gapTestProblems(items, runnable, runsAtHead)` in shared returns, for each not-met item that names a runnable test:
   - **not run** at the current head → "run `aom test run <files>` first";
   - **ran and passed** → "the test passed: mark the item met";
   - **ran and failed** → "the test fails: send the card back to build with the run as proof, do not finish without it".
3. `baFinalizeEvents`: a non-empty result **refuses the finalize report** with these lines, like other finalize refusals; no Desk item.
4. `requestFinalize` (owner) and any `requirement_gap` Desk item still opened: body and title name only tests the service cannot run, each marked "(the test service cannot run this: <reason>)"; a runnable test that ran shows its run as proof. Only `requirementGapBody`/`requirementGapTitle` change. The owner's finalize is never blocked.
5. Tests the service cannot run (end-to-end specs, manual checks, service off or unavailable) keep today's behaviour.

### 4.7 Instructions (agents' text)

- `packages/shared/src/prompt/instructions.ts`, `BOUNDARIES` "Tests" line: keep it and add: "A test your sandbox cannot run (it needs a nested sandbox, Unix sockets, a database, a real agent program, or anything else the sandbox blocks): run it on your committed card branch with `aom test run <test file>...`. The runner merges your branch onto the newest working branch and runs it in the sealed test box. The result and log go on the card as proof. Never ask the owner, the manager or DevOps to run a test for you, and never hand off with 'the owner must run this test' for a file this command can run; if the command refuses a file, say so with its reason."
- `packages/shared/src/roles/builtin.ts`: builder (cite the run as proof per acceptance criterion), tester (`aom test run` for unit files that need no environment; e2e stays with `aom env`/`aom test suite`), reviewer (may run a named test to confirm a finding), BA finalize ("A requirement whose proof is a test file: run it with `aom test run` before you judge the item. Never leave a requirement unmet for a test nobody ran.").
- Environment-help block: "To run a test, use `aom test run`, not `aom devops`."
- Bump the built-in role versions as the repository does when role text changes.
- Docs: `docs/USER-GUIDE.md` (requirement checklist, card Testing tab), `docs/RUNNER.md` (merge-check section: request jobs, their class and limit).

### 4.8 Web

Card detail Testing: a "Test runs" section (`AgentTestRuns.tsx`, separate from GWP-595's queue view) listing `agentRuns`, newest first: state chip (queued with place / running / passed / failed / conflict / no verdict / error / cancelled), the files, who asked (agent and role), **per suite (rev)** outcome, counts and failing tests (expandable), the tested commit (base + card → merge, short shas with copy), queue and run time, and the log attachment link per suite. Reuse the suite-result row components of the testing view.

## 5. Acceptance criteria → design → tests

| AC | Design | Test (unit unless stated) |
|---|---|---|
| 1. Agent runs named test files of its own card and gets the result in the shift | 4.1, 4.2, 4.3 | runner `aom-cli-test-run.test.ts` (fake IPC: queued → running → finished prints 4.1 text, exit codes, `--no-wait`, wait time-out); runner `agent-test-run.test.ts` (**rev**: `testrun.request` builds a `purpose:'request'` job with the fetched base commit and `jobId = runId`, submits to a fake `MergeCheckClient`, sends progress, re-redacts logs with a registered secret, returns the result); server `agent-test-runs.test.ts` (request → `testrun.request` enqueued to the shift's workstation with suite + relative files → result applied → status returns it) |
| 2. Result on the card as proof | 4.3, 4.5, 4.4, 4.8 | server: `cardTesting` returns `agentRuns` with every field and the log attachments; web `agent-test-runs.test.tsx` renders states, per-suite failing tests, shas, duration, log link |
| 3. Not for another card or repository, no arbitrary commands | 4.1, 4.2a, 4.3 | CLI: `--card`/`--repo`/`--cmd` → UsageError; runner: `../x`, `/etc/passwd`, `-x.test.ts`, a symlink, a missing file, `src/a.ts` refused; service unavailable refused; server: extra keys refused, another card's run id → unknown, a file outside every unit suite refused, a suite without `{files}` not chosen, BA-task/DevOps shift refused, a second open run refused, the command carries no argv (only suite + files) |
| 4. Instructions say to use the command | 4.7 | shared prompt tests: `renderInstructions` contains `aom test run` and "Never ask the owner, the manager or DevOps to run a test"; each built-in role checked; snapshot update |
| 5. "Would finish without" names no runnable test | 4.6 | shared `requirement-checklist.test.ts`: `gapTestProblems` (not run / passed / failed / not runnable / service off / last run unavailable); server `requirement-gate.test.ts`: BA finalize with a gap naming a runnable, unrun test is refused and opens no Desk item; owner finalize body names no runnable test; an e2e spec gap opens as today; web `desk-requirement-gap.test.tsx` shows the "cannot run" note |

Existing behaviour to protect **(rev)**: `merge-check-store.test.ts` (FIFO inside a class unchanged, resume order, new case: a merge job submitted after a request job starts first, `position` follows the order); `merge-check-job.test.ts` (new case: a named file missing after the merge → `could_not_run`; jobs without files unchanged); `post-merge-runs.test.ts` and `handoff-checks-*.test.ts` unchanged (this card no longer touches `units.ts`); finalize without gaps unchanged. The service's real-box tests (`AOM_BOX_REAL=1`) stay with the tester.

Manual check on the devbox: a builder shift runs `aom test run` on one test file; the run appears on the card with the log; then a red case.

## 6. Assumptions about GWP-591 (checked 2026-12-24, see section 0)

| # | Assumption | Result |
|---|---|---|
| A1 | Job contract with argv runs; service fetches the newest base | Did not hold: suite + files, submitter gives the base commit, per-suite result. Adapted in 4.2b, 4.3, 4.3b, 4.4. |
| A2 | Queue with classes and `agentConcurrency` | Did not hold: FIFO, one worker. Class order added in `store.ts` (4.3b). |
| A3 | Server → runner command → service exists | Did not hold: no server path. This card adds `testrun.request` (4.2b). |
| A4 | Same box for every job | Holds. |
| A5 | Service reads local unpushed card commits | Holds. |
| A6 | Project switch and `merge-check:1` announced | Did not hold: neither exists. `agent-test-run:1` + health check + `testServiceOn` (4.2a, 4.3). |
| A7 | Service redacts | Holds for secret shapes; the runner's re-redaction is required (4.2b). |

## 7. Risks

- **Long waits:** merge jobs go first. The CLI shows the place and stops waiting in time; the result lands anyway.
- **Uncommitted work is not tested:** the CLI warns; the instruction says "committed card branch".
- **Agent-written tests run real code:** that is what the box is for. The command limits which command line runs (owner-confirmed `handoffCmd`, built by the service) and where (the sealed box).
- **Gap refusal loop:** each refusal says what to do; runs are capped per day; the owner's own finalize is never blocked.
- **Overlap with GWP-592 (rev):** GWP-592 (in design) will add the merge queue's dispatch to the service and may touch `store.ts`. Keep the class order in one `queueOrder` function and the request command separate; if GWP-592 lands a generic job command first, send `purpose: 'request'` jobs through it. Do not touch merge order in `finalize.ts`.
- **Overlap with GWP-594/595:** the project switch extends `testServiceOn`; the board view stays separate from `AgentTestRuns.tsx`.
- **Size:** about 1000–1400 changed lines across runner, server, shared and web plus a migration (already recorded as large).

## 8. Files to change (summary)

- `packages/shared`: `src/runs/agent-test-run.ts` (new), `src/runs/index.ts`, `src/events/testing.ts`, `src/api/testing.ts`, `src/protocol/runner.ts` (commands, message, capability), `src/cards/requirement-checklist.ts`, `src/prompt/instructions.ts`, `src/prompt/commands.ts`, `src/roles/builtin.ts`; tests in `packages/shared/test/`.
- `apps/runner`: `src/aom/aom-cli.ts` (`test run`), `src/shifts/supervisor.ts` (route), `src/checks/agent-test-run.ts` (new: path checks, head, health, `testrun.request` handler), `src/runner.ts` (command switch, capability), `src/merge-check/store.ts` (class order), `src/merge-check/job.ts` (missing-file check); tests in `apps/runner/test/`. **(rev)** `src/checks/units.ts` is not changed.
- `apps/server`: `src/commands/agent-test-runs.ts` (new), `src/runner-gateway/handlers.ts` (rpc, command result, progress message), `src/commands/finalize.ts` and `src/commands/ba-finalize.ts` (4.6), `src/queries/testing.ts` (`agentRuns`), projection plus migration; tests in `apps/server/test/`.
- `apps/web`: card Testing view, `AgentTestRuns.tsx` (new) and its test.
- `docs/USER-GUIDE.md`, `docs/RUNNER.md`.

No end-to-end spec changes are needed. The tester may add a spec for the card's Testing view.
