# Test deploy restart at the reviewed commit may hard-stop the card

Backlog item: 7881d45e-58eb-4a68-b668-202c380c4b7d (found while designing GWP-167, see
`docs/investigations/GWP-167-card-c-test-environments-two-reliability-fixes-typ.md`, "Out of scope").

## 1. Question

`testDeployPass` stops a test environment that is healthy at a commit other than the reviewed one so it can start it
again at the reviewed commit. It asks for that stop with cause `failed`. Does the next test-environment pass then treat
that run as a failed start and hard-stop (or park) the card? If so, what is the smallest fix that stays limited to this
restart stop?

## 2. Findings (read from the code; the builder confirms it with a test first)

The full path, with line numbers at base `f419bea3`:

1. `testDeployPass` (`apps/server/src/commands/test-environments.ts:456`). For a queued card in the `test_deploy`
   server stage, `currentTestEnv` returns the live env. When it is `healthy` and `sources[repo].commit !== card.head_sha`,
   line 520 calls `requestStopIn(ctx, tx, env, null, 'failed')` and posts the "it is restarted at the reviewed commit"
   card message.
2. `requestStopIn` (`apps/server/src/commands/runs.ts:811`) sets `state='stopping'`, `stop_cause='failed'`, and enqueues
   `run.stop` with `reason: runEndReasonFor('failed')`. That is `'failed'` (`packages/shared/src/runs/types.ts:113-124`).
3. The runner (`apps/runner/src/runs/manager.ts:621-636`, `doStop`) ends the env with
   `finish(env, reason === 'failed' ? 'failed' : 'stopped', reason)`, so the state is **`failed`** and the end reason is
   `failed`. With all ports freed, no `stopProblem` is sent. With held ports, `finishHeld` sends a `stopProblem`, but
   the end reason is still `failed`.
4. `applyRunStatus` (`runs.ts:1220-1260`) stores `state='failed'`, `stop_reason='failed'`, and `stop_problem` NULL
   (or set, in the held-ports case). `failure_handled` stays `false`. It then triggers the dispatcher.
5. The next `testEnvironmentPass` (`test-environments.ts:385`) runs `handleFailedEnvironments` **before**
   `testDeployPass`. `handleFailedEnvironments` (`:588`) selects `purpose='test' AND state='failed' AND NOT
   failure_handled` and marks the row handled. The card is still `queued` with no claim. The `test_deploy` stage declares
   `environment: 'project'` (`packages/shared/src/workflows/builtin/code-v6.ts:271`), so `stageEnvironmentOf` returns
   `'project'`. `couldNotStop(env)` is `false`: `stop_problem` is NULL, or, in the held-ports case,
   `stop_reason === 'failed'`, which `couldNotStop` deliberately treats as a failed start.
6. The result depends on `devops_request_id` and `env_parks`:
   - `devops_request_id` NULL (the env replayed a plan), or `env_parks >= 2`: **`testEnvironmentHardStop(card,
     'run_failed', …, 'It failed before the DevOps engineer could look at it.')`**. The card is blocked, a test-environment
     Desk item is raised, and the failure text is posted. **This is the reported bug.**
   - `devops_request_id` set and `env_parks < 2` (no plan, which is the default in the test world): the card is
     **parked** (`TestEnvironmentParked`, "did not come up") and waits for a DevOps request that `requestStopIn` has
     already completed (`runs.ts:847`). This is the same bug in its other form. The card is parked for nothing, and a
     second restart would hard-stop it.

Reading the code, the bug is real on both branches. Nothing in between catches it: the card stays queued, the stage has
`environment: 'project'`, and `handleFailedEnvironments` runs before `testDeployPass` in the same pass. The builder
must still **write the test first and record in the handoff whether it failed before the fix** (AC1, constraint 1).

Side notes for the builder (the card's "Affected areas" list is partly wrong):
- `apps/server/src/runner-gateway/gateway.ts:38` `StopReason` and `apps/runner/src/shifts/supervisor.ts:413`
  `StopReason` are the reasons for **`shift.stop`**, not `run.stop`. They are unrelated to this bug and must not change.
- `RunStopCause` is server bookkeeping only and never crosses the wire (doc comment at `types.ts:94-96`). `run.stop`
  carries a `RunEndReason`.
- `failure_handled` already exists on `run_environments`. **No migration is needed.**

## 3. Options

| | Change | Effect | Cost and risk |
|---|---|---|---|
| **(a) Mark the run handled when the server stops it for a restart** | One `UPDATE run_environments SET failure_handled=true` next to the `requestStopIn` at `test-environments.ts:520` | `handleFailedEnvironments` never selects the row, however the run ends (failed, failed with held ports, or a real crash racing the stop). The next `testDeployPass` sees no live env and starts a new one at the reviewed commit. | One statement in apps/server. No shared or runner change. It follows an existing pattern: `runProblemEvents` (`:776-777`) does exactly this (`failure_handled=true`, then `requestStopIn(..., 'not_ready')`, which also maps to `failed`), and so does `sweepStuckStops` (`runs.ts:1590`). Weak point: the restarted run still shows as "failed" in the run record (`stop_reason='failed'`). Failed **test** runs are not in the live runs list (`runs.ts:216-218` keeps only failed manual runs and stop timeouts there). They appear only in the run history, and the card thread already says why the run was restarted. |
| (b) A non-failed stop cause (for example a new `restarted` cause mapped to `stopped`) | Add a cause to `RUN_STOP_CAUSES`, `END_REASON_FOR`, and `stopCauseText` in packages/shared; use it at `:520` | The runner ends the run `stopped`, which is a truthful record. No runner change is needed, because the cause never crosses the wire and an older runner already knows `stopped`. | It changes packages/shared as well. It does **not** cover the run that still ends `failed` (a crash racing the stop, or the scenario that AC1 and AC2 describe literally). Covering that needs a second guard in `handleFailedEnvironments` keyed on `stop_cause`, so the change is bigger than (a). Reusing the existing `swept` cause avoids the shared change but gives `swept` a second meaning in the event stream. |

## 4. Recommendation: option (a)

Option (a) is the smallest change (one statement), stays inside the test-environment pass in apps/server, and covers
every way the restarted run can end. That includes the literal AC scenario (`state failed`, `stop_problem` NULL, no
`devops_request_id`) and the parked variant. It leaves `requestStopIn`, the `failed` cause, `END_REASON_FOR`, and the
runner exactly as they are, so none of the other 22 `requestStopIn` callers can change (AC5). It does not touch
`couldNotStop` or the GWP-123/GWP-167 stop-problem branch.

### 4.1 Design

`apps/server/src/commands/test-environments.ts`, in `testDeployPass`, in the wrong-commit branch (`:518-520`):

```ts
if (card.head_sha && at && at !== card.head_sha) {
  // Healthy, but at another commit than the reviewed one: it is stopped and a new one is started next pass. The server
  // stops it on purpose, so however it ends (the runner reports this stop as `failed`) it is not a failed start:
  // handleFailedEnvironments must neither park nor hard-stop the card for it.
  await exec(tx, 'UPDATE run_environments SET failure_handled=true WHERE id=$1', [env.id]);
  await requestStopIn(ctx, tx, env, null, 'failed');
  ...
```

- `exec` is already imported (`:35`). Write the `UPDATE` in the same transaction, before or after `requestStopIn`. The
  row lock taken by the `UPDATE` makes it atomic with the stop request.
- Do **not** change the cause or `requestStopIn`.
- Do **not** add anything to `handleFailedEnvironments`. The existing `NOT e.failure_handled` filter is the guard.
- Optionally, update the doc comment of `handleFailedEnvironments` (`:582-587`) with one clause saying that an
  environment the server stopped to restart at the reviewed commit is marked handled when it is stopped.

What happens after the change:
- The run ends `failed` and is already handled, so pass N+1's `handleFailedEnvironments` skips it. In `testDeployPass`,
  `currentTestEnv` returns nothing (failed is not live), so `startTestRunIn(..., { noRebase: true })` sends a new
  `run.start` at the reviewed commit. The card stays `queued` in `test_deploy`, with no Desk item, no
  `TestEnvironmentParked`, and no "did not come up" or "failed before the DevOps engineer" message.
- If ports stay held, the run ends `failed` with a `stop_problem`. The UI still shows "Could not stop" with the "Stop
  again" button (`requestStopIn` re-sends for `state='failed' AND stop_problem IS NOT NULL`, whatever
  `failure_handled` is). If the new env needs those ports, it queues and the runner's "waits for port" message explains
  it. GWP-123 §3.4 is not reopened.
- When the env has a queued DevOps request, `requestStopIn` already completes it (unchanged). The new start asks for a
  new one if there is no plan.

### 4.2 Tests (apps/server, vitest; write them first)

Put them in `apps/server/test/code-v6-deploy.test.ts`, describe "the server-run Test deploy". That file already has the
lean workflow with the `test_deploy` stage and the helpers `cardInTestDeploy`, `envOf`, `status`, and `startFrames`.
The existing case "an environment healthy at another commit is not accepted" stops after the `run.stop`. Extend it, or
add new cases next to it:

1. **Reproduction (AC1, AC2, AC3)**, "a restart at the reviewed commit is not a failed start":
   - `cardInTestDeploy()`, `dispatcher().run()`, `env = envOf(card.id)`.
   - `UPDATE run_environments SET devops_request_id=NULL WHERE id=$1`. This is the hard-stop branch, the same trick as
     `queuedWithEnv` in `test-env-stop-reliability.test.ts:90`.
   - `status(env.id, 'healthy', { sources: [{ repoId: w.repoId, commit: SHA2 }] })`, then `dispatcher().run()`. Assert
     that a `run.stop` frame for `env.id` exists with `payload.reason === 'failed'` (unchanged).
   - Simulate the runner: `status(env.id, 'failed', { endReason: 'failed' })` (no `stopProblem`). Assert the row has
     `state='failed'`, `stop_problem` NULL, and `devops_request_id` NULL.
   - `dispatcher().run()` (or `testEnvironmentPass(ctx)`), then `r.barrier()`.
   - Assert: the card has `stage='test_deploy'`, `status='queued'`, and `park_problem` NULL. There is no `desk_items` row
     with `subkind='test_environment'` for the card and no `TestEnvironmentParked` event. No thread message contains
     "failed before the DevOps engineer could look at it" or "did not come up". `envOf(card.id)` is a **new** env (id
     differs, `state='requested'`), and a new `run.start` frame exists for it (`startFrames().length` grew by one) with
     no `rebaseCard`.
   - **Run this case before the fix.** It must fail on the hard stop (card `blocked`, Desk item with the hard-stop text).
     Say so in the handoff.
2. **Parked variant**, same flow with `devops_request_id` kept (the world's default, no plan). Before the fix the card is
   parked (`status='waiting'`, `park_problem='run_failed'`). After the fix it is queued, with no park, and a new env is
   started.
3. **Held ports variant** (optional): the runner ends with `{ endReason: 'failed', stopProblem: {...} }`. There is no
   hard stop, and the old env keeps `stop_problem`, so "Stop again" is still possible.
4. **Real failures still hard-stop (AC4)**: the cases that already exist cover this.
   `test-env-stop-reliability.test.ts:129` ("a real failed start (no stop problem) is still a hard stop") and `:141`
   (held ports with `failed`), and `code-v6-deploy.test.ts:131` (a failed start parks the card). Add one case in
   `code-v6-deploy.test.ts`: a `test_deploy` env with `devops_request_id` NULL ends `failed` **without** a server
   restart stop. It must still be hard-stopped with the usual text. This proves the fix is limited to the restart stop.

Then run the full `apps/server` and `apps/runner` vitest suites (`pnpm --filter` with each package's `test` script).
No runner change is expected. `apps/runner/test/deploy-restart-safety.test.ts` stays untouched.

### 4.3 Risks

- **Hiding a real failure.** Only the env the server has just decided to throw away is marked handled. If it crashes on
  its own in the same moment, nothing is lost, because a fresh env at the reviewed commit is started anyway and a
  failure of **that** env goes through `handleFailedEnvironments` as usual.
- **Other callers.** `requestStopIn`, `RUN_STOP_CAUSES`, `END_REASON_FOR`, `couldNotStop`, and the runner are
  unchanged, so `stopRun`, `expireRuns`, `sweepTestEnvironments`, `endTestEnvironmentIn`, `runProblemEvents`,
  workstation serving, and the rest behave as before.
- **Same file as GWP-187 and GWP-188** (`recordSuiteResult`, group post-merge-suites). The functions are different, so
  only a trivial merge is expected.

### 4.4 Acceptance criteria mapping

| AC | Covered by |
|---|---|
| 1. Unit test of the path; handoff says whether it confirmed the bug | Test 1 (and 2), run before the fix |
| 2. No `testEnvironmentHardStop` and no "failed before the DevOps engineer" message for the restart stop | `failure_handled=true` at `:520`; test 1 assertions |
| 3. A new test run at the reviewed commit, card not blocked | Unchanged `testDeployPass` start path; test 1 asserts the new env and `run.start` |
| 4. Real failures still hard-stop | Existing `test-env-stop-reliability.test.ts:129/141`, plus the new no-restart case in `code-v6-deploy.test.ts` |
| 5. Other `requestStopIn` callers unchanged; server and runner suites pass | No change outside the one branch; full suites run |
| 6. Backlog id kept | This report and the handoff name 7881d45e-58eb-4a68-b668-202c380c4b7d |
