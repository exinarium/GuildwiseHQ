# Loose ends of the project setup repairs: a hidden branch fault, a test copy that times out or fails without a reason, and the restart at the reviewed commit

Base: `release/guildwise2.0` at `3fac2606d`. Line numbers are from that commit.

## Question

This card has three follow-ups from the GWP-935 and GWP-941 work. Together they close backlog item 4c971214.

- **R1.** `bootstrapHoldsEnvironment` ignores the state of the setup job. After a setup job stops before its commit
  step, the "Working branch not found" (`branch_missing`) report for the repository stays hidden for ever.
- **R2a.** `env.ensure` answers `needs_access` but there is no tool item on the Desk. The test copy step then fails as
  `env_not_ready`, which hides the real cause.
- **R2b.** A grouped hold that lasts longer than 45 minutes makes the test copy step fail.
- **R3.** The endless "restarted at the reviewed commit" loop seen on GWP-941. Does it still happen on this branch?

For each point I checked first whether it is still real on `release/guildwise2.0`.

## Findings

### R1: real

`apps/server/src/commands/workstation-setup.ts:339`:

```sql
SELECT 1 FROM bootstrap_jobs j JOIN bootstrap_steps s ON s.job_id = j.id AND s.step = 'commit'
 WHERE j.project_id=$1 AND s.state NOT IN ('done','skipped')
```

- The job state plays no part. If a step before the commit step fails, the commit row stays `waiting`, so the hold is
  true for ever.
- How a job can end (from `packages/shared/src/bootstrap/steps.ts:48` and `derive.ts` `jobStateOf`):
  - `bootstrap_jobs.state` is `running`, `failed` or `done`. The projection derives it after every step event
    (`projections/bootstrap.ts` `refreshJob`).
  - The job is `failed` as soon as any step is `failed`.
  - **The product has no "cancelled" or "abandoned" state, and no cancel route.** The routes are
    list/get/retry/skip only (`routes/bootstrap.ts`). Every way a job stops before its commit step is a
    `BootstrapStepFailed`. Three different paths write it:
    1. **failed**: the runner answers the step with a refusal code (`applyBootstrapStepResult`, `r.ok === false`,
       for example `starter_failed`).
    2. **cancelled / refused on the computer**: the runner answers the command itself with an error
       (`ok:false`). The step fails as `internal` (`engine.ts:620-627`). This is the closest real thing to "cancelled".
    3. **abandoned (the server gives up)**: the backstop in `bootstrap/pass.ts` `settle` finds the step's runner command
       `failed` (the attempt limit ran out, or an at-most-once command lost its answer) or gone. It fails the step as
       `runner_lost` (`pass.ts:62-68`).
  - A failed job is not final: Try again (`retryStep`) puts the step back to `waiting`, and the job is `running` again.
- The hold has three callers, and all of them are meant to wait only while the setup is still making the first version:
  - `environmentRequestEvents` (`:373-377`, only for `repo_cloned` / `repo_found`);
  - `firstBranchEvents` (`:915`);
  - `hygieneReportEvents` (`hygiene.ts:694`). This is the only place a `branch_missing` report comes from on the
    server. `branchProblemEvents` in `shifts.ts` does not use the hold.

### R2a: real

`bootstrap/engine.ts:414-448` `bootstrapEnvChecked`: on `needs_access` it links the newest open `kind='tool'` Desk item of
the project on the computer. Failing that, it looks for a tool item declined since the step started. Otherwise it falls
through to `fail('env_not_ready')`. The existing test `bootstrap-testcopy-env.test.ts:277` ("a needs_access answer with
nothing on the Desk is not ready") even asserts this.

The runner reports `needs_access` in many cases that have no tool item (`apps/runner/src/toolchain/ensure.ts`):

| Cause on the computer | Tool item on the Desk? |
|---|---|
| Tool manager `held` (`:1281-1285`) | Yes, from `tool.request` (`commands/tools.ts` `applyToolRequest`). That handler drops the request (no item) when the computer is not active or does not serve the org. |
| Tool manager `declined` (`:1287-1291`) | A closed item. It is missed when the decline is older than the step start (`lastDeclinedTool` uses `since = started_at`). |
| System dependency / manual install (`needsAccess(why, fix)` `:1242`, Chromium libraries `:1565`) | Never: a person must install it on the machine. |
| `TOOLS_ONLY_DEFERRED` (`:1269`), `CHANGED_SINCE_APPROVAL` (`:883`, `:1332`) | Never. |

The report the computer sent is kept: `project_environments.report` (jsonb, `tools[]` with `tool`, `status`, `detail`,
`fix`). The Computers page already shows it, so the true reason is available on the server without any runner change.

### R2b: real

- A grouped approval holds the `env.ensure` command on the computer (`runner.ts` `holdEnvPlanned` → `holdOrAnswer`).
  The command is answered only after the yes, so `project_environments` stays `preparing`, and its `updated_at` is the
  time of the request.
- `bootstrap/pass.ts:111-113`: when the state is still `preparing` after `PREPARE_STALE_MS` (45 min,
  `workstation-setup.ts:44`), the step fails `env_not_ready`. So a person who answers the next morning finds a failed step.
  A yes still runs the check, but its answer is ignored (the step is no longer `running`), and the copy never starts by
  itself.
- The hold is mirrored on the server in `workstation_holds`: `command_id` is the runner command id as text,
  `project_id` comes from the command payload (`holdSubject`), and `desk_item_id`, `closed_at` and `close_reason` are
  stored there too (`migrations/3028_workstation_holds.sql`). So the server can tell "waiting for a person" apart from
  "the check is stuck".
- The computer itself drops a hold after 24 h (`HELD_TTL_MS`, `apps/runner/src/policy/held.ts:25`). That is a runner
  rule and outside this card. After it, today's behaviour applies.
- **"No" does not give `env_tool_declined` today for a grouped hold.** A no (on the computer, or relayed from the Desk)
  answers the command `ok:false` with the error `HELD_DENIED_REASON` ('denied on the computer', `runner.ts`
  `refuseHeld` :7241). `applyEnvEnsureResult` (`workstation-setup.ts:482-494`) turns every `ok:false` into a `ready`
  report ("Not checked: ..."). `bootstrapEnvChecked` then **starts the test copy**, or does nothing if the 45 minutes
  have already failed the step. Only the *tool item* no gives `env_tool_declined` today (`testCopyToolDeclinedIn`,
  `pass.ts:80-98`). The acceptance criterion "'No' still gives `env_tool_declined`" therefore needs a small change for
  the grouped hold.

### R3: not reproducible on `release/guildwise2.0` (by reading; the builder must confirm with a test)

- GWP-713 (`8edba6725`, 2026-12-25) is on `origin/release/guildwise2.0` and `origin/development`. It is **not** on
  `origin/main` (checked with `git merge-base --is-ancestor`).
- `testDeployPass` (`test-environments.ts:877-915`) handles an environment that is healthy but at a commit other than
  `card.head_sha`:
  - The first time for that reviewed commit, it restarts the environment and posts a note with the marker
    `data.testDeployRestartOf = <reviewed>` (`:887-902`).
  - The second time, it stops the environment and appends `reviewLapsedAtTestDeployEvents` (`:904-914`). That event is
    `TestDeployReviewLapsed`, whose projection (`projections/code-v6.ts:182`) sets `stage='review'` and
    `head_sha = actual`, and posts one plain note.
  - `restartedFor` (`:754`) survives a server restart (the marker is on the thread) and also matches the old note text.
- A manual move from Build to Test goes through `testDeployRouting` (`cards.ts:771`). It routes the card to the same
  `test_deploy` stage, so the same bound applies: at most one restart, then the card goes to Review.
- The loop seen on 2 January (restarts every minute, no Desk item) is exactly GWP-713's "Fault 2". It fits a server build
  without `8edba6725`, for example one built from `main`. I cannot see which build the live board runs.
- What is not covered yet: the existing tests (`code-v6-deploy.test.ts:335`, `:391`) reach Test deploy through the
  reviews. None of them takes the GWP-941 path (a manual move Build → Test with an unreviewed head). The builder adds
  that test. If it passes on unchanged code, R3 makes no code change. This follows the card, and it keeps the GWP-713
  rule ("do not change the GWP-713 restart rule").

## Options

### R1

| Option | Verdict |
|---|---|
| A. Add `j.state = 'running'` to the hold query (one place, all three callers) | **Recommended.** It is what the card asks ("the hold applies only while the setup job is still running"). A retry makes the job `running` again, so the hold comes back by itself. |
| B. Check the job state only in `hygieneReportEvents` | Rejected. The other two callers would still hold for ever after a failed setup (no env check on `repo_cloned`/`repo_found`, no recheck on the first branch). It keeps two meanings of one rule. |
| C. Add a "cancelled"/"abandoned" job state | Rejected. No such flow exists in the product, and it would be new behaviour outside the card. |

Effect on the other two callers when the job has failed: they behave as for any project that has no running setup.
There is no "no commits yet" item, because `emptyRepoNoticeEvents` (`:559`) never makes one for a project that has a
bootstrap job. The job's own test copy check (`bootstrap_testcopy`) was never held. A **failed commit step** also
releases the hold: nothing will make the branch until a person clicks Try again, so the report is true. I read this as
narrowing the hold, not widening it.

### R2a

| Option | Verdict |
|---|---|
| A. Keep failing, but with a new code `env_needs_access` whose page text lists what is missing (from the stored report) and says why the Desk cannot approve it. Keep a short link window (60 s) so a tool item that arrives just after the answer is still linked and waited on. | **Recommended** |
| B. The server creates a `tool` Desk item itself | Rejected. It cannot approve a system package or a manual install, because a yes would do nothing. It would also create a second approval path next to the tool manager (the GWP-935 rule: no new install path). |
| C. Wait with no limit | Rejected. If no item ever comes, the wait is silent, which GWP-935 ruled out. |

### R2b

| Option | Verdict |
|---|---|
| A. While an open `workstation_holds` row exists for the step's check, `settle` does not time the step out. The 45 min count starts again when the hold closes. A no (`HELD_DENIED_REASON`) fails the step `env_tool_declined`. The setup page shows the hold's Desk item. | **Recommended** |
| B. Raise `PREPARE_STALE_MS` | Rejected. It also changes the non-setup preparing window (`environmentRequestEvents:398`), and any limit still fails the person who answers later. |

### R3

| Option | Verdict |
|---|---|
| A. A reproduction test only (the GWP-941 path). No code change if it passes. | **Recommended.** It is what the card asks when the loop is gone. |
| B. Change the rule to "two restarts per (X, Y) pair" | Only if the test shows a loop on this branch (see the fallback below). Otherwise it is out of scope, because it changes the GWP-713 rule. |

## Design

### R1: `apps/server/src/commands/workstation-setup.ts`

```ts
/**
 * True while a running bootstrap job of the project has not yet finished its commit step (done, skipped or not needed).
 * A job that stopped before it (a failed, refused or abandoned step) holds nothing; Try again makes it running again.
 */
export async function bootstrapHoldsEnvironment(tx: Tx, projectId: string): Promise<boolean> {
  const hold = await one(
    tx,
    `SELECT 1 FROM bootstrap_jobs j JOIN bootstrap_steps s ON s.job_id = j.id AND s.step = 'commit'
      WHERE j.project_id=$1 AND j.state='running' AND s.state NOT IN ('done','skipped')`,
    [projectId],
  );
  return !!hold;
}
```

- Update the comment at `hygiene.ts:688` ("...still making (running) has no working branch...").
- No migration. `bootstrap_jobs.state` already exists, and the projection derives it.
- The report appears on the first hygiene report after the job stopped (routine housekeeping or a DevOps hygiene
  request). No new trigger is needed: the hold is read when the report arrives.

### R2a: needs_access with nothing to link

`packages/shared/src/bootstrap/errors.ts`: add `'env_needs_access'` to `BOOTSTRAP_ERROR_CODES`, after `env_not_ready`.
There is no DB check constraint on `bootstrap_steps.error_code`, so no migration is needed.

`packages/shared/src/bootstrap/words.ts` `failureText`:

```ts
case 'env_needs_access':
  return {
    title: `${computer} needs something before the test copy can start.`,
    body: `It cannot be approved on the Desk: it has to be done on ${computer} itself. What is missing is listed below. Do it there and try again, or skip and start the test copy later.`,
  };
```

Add `BOOTSTRAP_WORDS.whatIsMissing = 'What is missing:'`.

`apps/server/src/bootstrap/engine.ts` `bootstrapEnvChecked`, `needs_access` branch, after the open-item and declined
checks:

```ts
export const NEEDS_ACCESS_LINK_GRACE_MS = 60_000;
...
// nothing to link yet: a tool question may still be on its way (tool.request and this answer travel separately);
// the pass looks again, and after the grace the step fails with what the computer said is missing
const pe = await one(tx, 'SELECT updated_at FROM project_environments WHERE project_id=$1 AND workstation_id=$2 AND request_id=$3',
  [projectId, workstationId, requestId]);
const at = pe ? new Date(pe.updated_at as Date).getTime() : 0;
if (ctx.clock.now().getTime() - at < NEEDS_ACCESS_LINK_GRACE_MS) return null;
await fail('env_needs_access', {});
return job.id as string;
```

- `needs_access` never reaches `fail('env_not_ready')` any more. `failed` and the stale `preparing` case keep
  `env_not_ready`.
- `settle` (`pass.ts:110-118`) already calls `bootstrapEnvChecked` on every pass while the check is current and not
  `preparing`. So within the grace, a late tool item is linked (`BootstrapStepNeedsYou`, then the usual Desk wait), and
  after the grace the step fails. No change in `pass.ts` is needed for R2a.
- `bootstrapEnvChecked` returns `null` in the grace case. `applyEnvEnsureResult` then does not call `advanceBootstrap`,
  which is correct.

`apps/server/src/bootstrap/dto.ts` `testCopyDetails`: for a failed step with `error_code = 'env_needs_access'`, read
`SELECT report FROM project_environments WHERE project_id=$1 AND workstation_id=$2`. When `report.state === 'needs_access'`,
set

```ts
out.output = {
  reason: BOOTSTRAP_WORDS.whatIsMissing,
  lines: tools.filter((t) => t.status === 'needs_access')
    .flatMap((t) => [`${t.tool}: ${t.detail ?? 'needs access'}`, ...(t.fix ? [t.fix] : [])])
    .slice(0, 15).map((l) => l.slice(0, 300)),
};
```

With no tools listed, use `lines = [report.summary]`. Parse the report with `EnvironmentReportSchema.safeParse` and show
nothing when it fails. `loadSteps` does not map `error_code`, so pass the testcopy row's `error_code` into
`testCopyDetails` from `stepRows`, or read it in the same query. The web already renders
`error.output` for any code (`BootstrapStepList.tsx:172-185`), so **no web change is needed**. `openDeskItemId` keeps
working: if a tool item opens after the failure, the callout shows "Open Desk".

### R2b: a grouped hold does not time out, a yes starts the copy, a no is declined

`apps/server/src/bootstrap/env-gate.ts` (db and shared only, so there is no import loop). Add a helper:

```ts
/**
 * The computer's hold on the environment check a setup test copy waits for (a grouped approval holds the `env.ensure`
 * command until a yes): the newest one, open or closed. Null when the check was never held.
 */
export async function envCheckHoldOf(db: Queryable, projectId: string, workstationId: string, requestId: string)
  : Promise<{ open: boolean; deskItemId: string | null; closedAt: Date | null } | null> {
  const r = await one(db,
    `SELECT h.closed_at, h.desk_item_id FROM workstation_holds h
       JOIN runner_commands c ON c.workstation_id = h.workstation_id AND c.type = 'env.ensure'
                             AND c.payload->>'requestId' = $3
      WHERE h.workstation_id = $2
        AND (h.command_id = c.id::text OR (h.kind = 'group' AND h.project_id = $1))
      ORDER BY h.closed_at IS NULL DESC, h.closed_at DESC NULLS FIRST LIMIT 1`,
    [projectId, workstationId, requestId]);
  if (!r) return null;
  return { open: !r.closed_at, deskItemId: (r.desk_item_id as string | null) ?? null, closedAt: (r.closed_at as Date | null) ?? null };
}
```

Check the `runner_commands.id` column type (uuid). `workstation_holds.command_id` is text, hence `c.id::text`. Keep the
`group` alternative, because a grouped hold's `commandId` may belong to another member. Limit it to the same
`project_id`.

`apps/server/src/bootstrap/pass.ts` `settle`, the branch `if (pe.state === 'preparing')` (`:111-114`):

```ts
if (pe.state === 'preparing') {
  // waiting for a person's yes on the computer's hold: no time limit; the limit counts from when the hold closed
  const hold = await envCheckHoldOf(tx, projectId, wsId, step.envCheckId);
  if (hold?.open) return;
  const since = Math.max(new Date(pe.updated_at as Date).getTime(), hold?.closedAt ? hold.closedAt.getTime() : 0);
  if (ctx.clock.now().getTime() - since >= PREPARE_STALE_MS)
    await ctx.store.append([ev('BootstrapStepFailed', { code: 'env_not_ready', facts: {} })], { tx });
  return;
}
```

Use `ctx.clock.now()` here instead of `Date.now()`. It is the same value in production, and tests can move the clock.
"A time limit on the test copy run itself, after the hold is released, stays as it is": the 45 minutes still apply,
counted from the release.

`apps/server/src/commands/workstation-setup.ts` `applyEnvEnsureResult` (`:532-535`): tell the test copy about a no on
the hold. Do not change the `EnvironmentPrepared` report for anyone else:

```ts
const denied = !ok && error === HELD_DENIED_REASON; // from @aom/shared
testCopyJob = await bootstrapEnvChecked(ctx, tx, project.id, workstationId, payload.requestId, report, { denied });
```

`bootstrapEnvChecked` gets `opts: { denied?: boolean } = {}`. After it has found the waiting step, and before the
`ready` branch, add `if (opts.denied) { await fail('env_tool_declined', {}); return job.id as string; }`. A yes needs
nothing new: the runner runs the held command, and its answer carries the same `requestId`, so `ready` starts the copy
(`startTestCopyIn`) with no click. `HELD_EXPIRED_REASON` (the computer's 24 h) keeps today's behaviour.

`packages/shared/src/bootstrap/words.ts`, `env_tool_declined` with no `toolId` (the grouped hold names no single tool):
title `You said no to preparing the test copy on ${computer}.`, body unchanged. The title with `toolId` is unchanged.
Retry already works: `askToolsAgainIn` finds no declined tool items and sends nothing, and the new forced check is held
again for a new yes.

`apps/server/src/bootstrap/dto.ts`: while the step is running, has no `envId`, has an `envCheckId` and has no
`waitingFor`, look up `envCheckHoldOf` in `testCopyDetails` (new field `heldDeskItemId`). In the step mapping, ahead of
the `checking` note, set
`dto.needsYou = { kind: 'desk', count: 1, deskItemId: copy.heldDeskItemId, text: BOOTSTRAP_WORDS.waitingForSetupYes(computer) }`,
where `waitingForSetupYes = (c) => \`Waiting for your yes on the Desk: prepare the test copy on ${c}\``. The web
already renders `needsYou.kind === 'desk'` with the text and "Open Desk", so no web change is needed. Keep the tools step
texts: an E2E spec asserts them.

Do **not** use `BootstrapStepNeedsYou`/`waiting_for` for the hold. The `waitingFor` branch in `settle` reads
`desk_items.answer_option`, and a closed hold item has no `approved` answer, so that branch would fail a yes as declined.

### R3: test only

Add a test in `apps/server/test/code-v6-deploy.test.ts`, in the describe "Test deploy: no rebase, one restart, then the
review lapses" (it has `healthyAt`, `restartNotes` and `lapseNotes`). Call it "a card moved from Build to Test with an
unreviewed head restarts once, then goes back to Review":

1. `cardInTestDeploy()` (reviewed and `head_sha` = SHA1).
2. `POST /api/cards/:id/move` to `build`, then to `test` (as the owner). Assert that the stage is `test_deploy`
   (`testDeployRouting`).
3. `dispatcher().run()`. `healthyAt(card.id, SHA2)`: one `run.stop` and one restart note with `testDeployRestartOf = SHA1`.
   Then `status(env1, 'failed', { endReason: 'failed' })`.
4. `dispatcher().run()`. A new env. `healthyAt(card.id, SHA2)`: the card is in `review` with `head_sha` SHA2. There is
   exactly one lapse note, still one restart note, and no Desk item for the card.
5. Two more `dispatcher().run()`: no new `run.start` and no new notes.

If this passes on unchanged code, R3 makes no code change. The hand-off names this test as the proof. **Fallback, only
if the test shows a loop:** find why `restartedFor` misses on that path and fix that. Keep the stop keyed on the (X, Y)
pair: no third restart, one plain note ("The newest commit X of REF has no review yet, so REF goes back to Review. The
test environment is stopped."), and `reviewLapsedAtTestDeployEvents`. Report the cause in the hand-off.

## Tests (one file per command: `AOM_TEST_WORKERS=2`, `aom-env --timeout 20`)

`apps/server/test/bootstrap-testcopy-env.test.ts`:

- **R1** (new describe "a setup that stopped before its first version"). Build a local helper from the existing hygiene
  test: spec, `report` with `branch_missing`, `reportOnce` and `findings`. For each case, assert that
  `bootstrapHoldsEnvironment(ctx.pool, projectId)` is false, and that the hygiene report keeps the `branch_missing`
  problem and opens the finding:
  - (a) failed: the starter step is answered `{ ok:false, code:'starter_failed', facts:{} }`;
  - (b) refused or cancelled on the computer: the starter step is answered with `ok:false` (command error), so the step
    fails `internal`;
  - (c) abandoned: `UPDATE runner_commands SET status='failed' WHERE id=<starter command id>`, then `bootstrapPass`,
    so the step fails `runner_lost`;
  - control: after (a), Try again (`POST .../steps/starter/retry`) makes the job `running` again and hides the report
    again;
  - the existing test (`:284`, commit running hidden, commit done reported) stays as it is. It is the running and the
    success control.
- **R2a**: replace the test at `:277`. needs_access with nothing on the Desk: at first the step is still `running` with
  no error. After `UPDATE project_environments SET updated_at = now() - interval '2 minutes'` and `bootstrapPass`, it is
  `failed` with code `env_needs_access`, **not** `env_not_ready`. `error.output.reason === 'What is missing:'`, and the
  lines include the report's tool entry (send `tools: [{ stack:'node', tool:'Chromium system libraries', status:'needs_access', detail:'...', fix:'...' }]`).
  Add a second case: needs_access, then a tool item inserted, then `bootstrapPass`. The step waits on that item
  (`needsYou.kind === 'desk'`, `deskItemId`), with no failure.
- **R2b**: after `upToCommit`, the check is held. Send `approvals.held` with one item (`kind:'group'` or `'env.ensure'`,
  `commandId` = the `env.ensure` command id), or insert the `workstation_holds` row directly. Then backdate
  `project_environments.updated_at` by 10 hours (or move `w.t.clock`) and run `bootstrapPass`. The step is still
  `running`, there is no `env_not_ready`, and `needsYou` points at the hold's Desk item. Close the hold (report an empty
  held list) and answer the check `ready`: `run.start` is sent with no retry. Second case: the check is answered
  `ok:false` with `HELD_DENIED_REASON`. The step fails `env_tool_declined` with the title "You said no to preparing the
  test copy on ...", and there is no `run.start`. Third case (the limit after release): the hold closed more than 45 min
  ago and the state is still `preparing`, so the step fails `env_not_ready` as before.
- The existing tests WAITA, WAITB and WAITC must pass unchanged.

`apps/server/test/code-v6-deploy.test.ts`: the R3 test above.

`packages/shared/test/bootstrap.test.ts`: `failureText('env_needs_access', ...)`, and `env_tool_declined` with and
without `toolId`.

Then run typecheck and lint over `apps/server` and `packages/shared`. No web file changes, so no web test is needed.

## Acceptance criteria mapping

| Criterion | Where |
|---|---|
| R1 failed / cancelled / abandoned: the hold is released and `branch_missing` appears | `bootstrapHoldsEnvironment` `j.state='running'`; three R1 tests (a), (b), (c) |
| R1 running or commit pending: hidden as today | unchanged hold for a running job; the existing test `:284`, plus the retry control |
| R2a: never `env_not_ready`; waits on an item or fails with a plain reason | `bootstrapEnvChecked` link window plus `env_needs_access`; DTO `output` from the stored report; two R2a tests |
| R2b: no failure after 45 min while waiting; a yes starts by itself; a no gives `env_tool_declined` | `settle` `envCheckHoldOf`; `applyEnvEnsureResult` `denied`; three R2b tests |
| R3: reproduce; no loop means no code change | the move test in `code-v6-deploy.test.ts` |
| A point found not real is reported with its test | R3 (see above). R1, R2a and R2b are real. |
| Tests, typecheck and lint pass; nothing else changes | the files listed; no web, runner or migration change |
| Hand-off: backlog 4c971214 can be dropped | the builder's hand-off |

## Risks

- **Other callers of the hold (R1).** After a failed setup, `repo_cloned`/`repo_found` can queue `env.ensure`, and the
  first branch triggers a recheck, as for any project. There is no empty-repository item (`emptyRepoNoticeEvents`
  skips bootstrap projects). A retry brings the hold back.
- **"Cancelled" and "abandoned" are readings.** The product has no such job states. The hand-off must say which paths
  the tests use ((b) refused on the computer, (c) `runner_lost`).
- **A repointed check during a long hold (R2b, existing behaviour, not changed).** After 45 min, a non-forced
  `environmentRequestEvents` (for example `repo_found`) may queue a new check. The step then waits for that one, and
  the computer holds it again, so the person may be asked twice. Leave it as it is and mention it in the hand-off.
- **24 h expiry on the computer (R2b).** Unchanged runner rule. An expired hold answers `HELD_EXPIRED_REASON`, and
  today's path applies to it.
- **Old runners** (no `workstation_keys`) send no check, so nothing changes for them.
- **E2E:** `e2e/tests/bootstrap.spec.ts` asserts only the tools-step texts, and those are unchanged. No spec change is
  needed.
- **Import loop:** `envCheckHoldOf` goes in `env-gate.ts`. `workstation-setup.ts` already imports `HELD_DENIED_REASON`
  from `@aom/shared` only.
