# GWP-703: Waiting for a free test environment: the missing tests, and one note per wait

Follow-up of GWP-673 (background: `docs/investigations/GWP-673-a-full-workstation-is-not-a-fault-cards-wait-in-te.md`).

## Questions

1. Does any server test reach the `env_limit` branch of `runProblemEvents` (a tester rejects with `run_failed` while
   other cards hold every test environment)?
2. In a custom workflow whose `test_deploy` server stage does not declare `environment: 'project'`, is the note
   "waits for a free test environment" posted again on every dispatcher pass?
3. Can an end-to-end scenario with a real runner, a limit of 1 and two cards run here, and how?

## Findings

### 1. The `env_limit` branch of `runProblemEvents` is not reached by any test today

`apps/server/src/commands/test-environments.ts:1024` `runProblemEvents` calls `startTestRunIn(..., { ownStopsFree: true,
forceDevops: true, ... })`. With `ownStopsFree` set, `envFullFor` (line 257):

- does not count the card's own environment that was just sent a stop,
- ignores the runner's "recently full" hold (`runnerFull` needs `!ownStopsFree`),
- ignores the cards waiting ahead (`AND NOT $4::boolean` in the `ahead` query).

So the branch is taken **only when other environments alone fill the limit** (`live >= caps.max`). The two existing tests
in `test-env-limit-wait.test.ts` ("with another card already waiting", "with the runner recently full and nobody
waiting") assert only "no Desk item"; in both, `live` is 0 once the own environment is excluded, so the start goes ahead,
files a forced DevOps request and the card is parked. Neither reaches `env_limit`. This confirms the code graph.

To reach it, another card must hold every slot while the rejected card's own environment is still live. With a limit of
N, the card's own environment plus N other holders means N+1 live environments, which can only happen when the limit
went down after they started (the runner reports `maxRunEnvironments` in its hello; the owner can lower it). The test
therefore starts with a limit of 2, lets A and C each get an environment, then sets the limit to 1 before A's tester
rejects. This is the same `setMax` the GWP-673 test already uses.

What the branch does (read from the code, the test must pin it):

- `startTestRunInner` -> `noteEnvWaitIn` inserts a `test_env_waits` row and posts
  `"<A> waits for a free test environment: <ws> runs 1 of 1 (<holders>). It starts by itself when one stops."`.
  The holders list comes from `envHolders` and includes C (and A itself, whose environment is stopping but still live).
- `runProblemEvents` adds a second message: `"... The workstation runs its limit of test environments; <A> waits for a free one."`
- No `TestEnvironmentParked`, no DevOps request, no Desk item, `env_parks` unchanged.
- `applyShiftRejected` (shifts.ts:1997) puts nothing else in place for `environment_not_ready` (no back-off, no streak),
  so the card is `queued`, unclaimed, **in stage `test`** (board column "Test"). It is not moved back to `test_deploy`:
  `provisionPass` (`NEEDS_ENV_SQL`, the `test` stage has `environment: 'project'`) starts the new environment once a slot
  is free. The card's wording "waiting in Test deploy" means the Test column. The test should assert the real stage
  (`test`) and that the card is not failed, blocked or parked. The message text "the Test deploy pass starts it" is
  slightly inaccurate for this path (the provision pass does it). That text is not in scope, so leave it unchanged.

### 2. The note repeats on every pass in such a custom workflow (confirmed by reading the code)

- The schema lets a `server` stage carry any `environment`; the default is `'none'`
  (`packages/shared/src/workflows/schema.ts:184`). Validation rule 13 (`validate.ts:512`) only checks `'project'` stages
  and skips server stages. A custom workflow with a `test_deploy` server stage without `environment: 'project'` is valid.
  The built-in code v6 sets it (`builtin/code-v6.ts:271`).
- `testDeployPass` selects cards by the `server.action` in the definition (`dueServerStageCards`, `server-stage-due.ts`),
  **not** by `environment`. So it starts environments, and makes cards wait, in that custom stage just as in code v6
  (`testDeploySkipReason` does not look at the stage either).
- `testEnvironmentPass` runs `pruneEnvWaits` **first** on every pass. Its "still waiting" condition requires
  `st.environment='project'` (line 321). For the custom stage the row is deleted at the start of every pass; then
  `testDeployPass` -> `startTestRunIn` -> `noteEnvWaitIn` inserts it again, `RETURNING (xmax = 0)` reports a fresh
  insert, and the note is posted again. **One note per pass.**
- Side effects of the same cause: `since` is reset on every pass, so the card loses its place in the queue
  (`envFullFor` orders waiters by `since`), and the long-wait signal (`detectEnvWaits`, fingerprint on `since`,
  threshold `since <= now - envWaitAlertMin`) never fires.

The default workflow is not affected: its `test_deploy` and `test` stages both carry `environment: 'project'`, so the
row survives and `ON CONFLICT ... DO UPDATE` keeps `since` and posts nothing.

Following the card's rule "fix only if the test proves it", the builder writes the custom-workflow test first and
watches it fail (more than one note after several passes). Only then do they apply the fix below.

### 3. A real runner cannot start card test environments in the e2e harness as it stands

- Every e2e runner runs the mock runtime (`AOM_RUNNER_MOCK=1`; real Claude is blocked). A runner with the mock runtime
  announces `runs:1, runs:2` but **not `runs:3`** (`apps/runner/src/runner.ts:3691-3700`). The server reads `runs:3` as
  `caps.testEnv` (`commands/runs.ts:474`). Without it, `startTestRunInner` skips with "the runner on its workstation
  cannot start test environments", and `testDeployPass` raises a Desk item. `test-loop.spec.ts` says this outright
  ("this runner announces no test environments").
- The server writes `workstation_capabilities.capabilities` only from the runner's hello
  (`runner-gateway/handlers.ts:1487`). The runner's `RunManager.startEnv` (`apps/runner/src/runs/manager.ts:451`) is
  generic: it enforces `maxRunEnvironments` from `config.json` (default 3, read fresh on every start) and refuses with
  `code: env_limit`. It needs no `runs:3` for a start without `rebaseCard` (Test deploy always sends `noRebase`).

So a real-runner scenario is possible without product changes. The spec adds `runs:3` to the workstation's row in the
database after the runner connected; this is the same kind of DB set-up e2e specs already do with `q`. It sets the
runner's own limit to 1 in `config.json` before the start; the hello then also sets the server's limit to 1.

## Options

### Fix for the repeated note

| Option | What | Verdict |
| --- | --- | --- |
| **A. Keep the waiter row while the card is in a `test_deploy` server stage** | In `pruneEnvWaits`, a row also survives when the card's stage is a server stage whose action is `test_deploy`, whatever its `environment` | **Recommended.** It fixes the cause (the row is deleted although a pass still reaches the card), so `since`, queue order and the long-wait signal are fixed too. It is one SQL condition in apps/server, and the default workflow is unaffected (its stages are already `'project'`). |
| B. Dedupe the note in `noteEnvWaitIn` (a `noted_at` column, or look up the last note) | Remember that the note was sent | Rejected: needs a migration, leaves `since` resetting every pass (queue order, long-wait signal still broken). |
| C. Force `environment: 'project'` on `test_deploy` stages (validation or catalogue projection) | Normalise custom workflows | Rejected: changes packages/shared and existing custom workflows, and the card keeps the change in apps/server. |

### E2E placement

| Option | Verdict |
| --- | --- |
| **`e2e/tests/test-env-limit-wait.spec.ts`, normal suite, `startRunner` from `e2e/support/runner.ts` (a real runner process, mock runtime), its own Playwright project with `dependencies: ['auth']`** | **Recommended.** It is the same pattern as `test-loop.spec.ts`, `run-steps.spec.ts` and `workability.spec.ts`. It needs no safety box. |
| `e2e/combined/specs/*` | Not needed: the combined harness exists to test the safety box and DevOps approvals, none of which this scenario uses. |

## Design

### Production change (only after the failing test, apps/server only)

`apps/server/src/commands/test-environments.ts`, `pruneEnvWaits`: join `workflow_versions` and widen the stage
condition. Use the same JSON containment as `dueServerStageCards`:

```ts
/** A `test_deploy` server stage of the card's workflow (any `environment`: the test deploy pass reaches it either way). */
const TEST_DEPLOY_STAGE = `(st.kind = 'server' AND wv.definition @> jsonb_build_object('stages', jsonb_build_array(
        jsonb_build_object('id', c.stage, 'server', jsonb_build_object('action', 'test_deploy')))))`;

async function pruneEnvWaits(ctx: Ctx): Promise<void> {
  await exec(
    ctx.pool,
    `DELETE FROM test_env_waits w
      WHERE NOT EXISTS (SELECT 1 FROM cards c JOIN projects p ON p.id = c.project_id
                           JOIN workflow_stages st ON st.workflow_version_id = c.workflow_version_id AND st.stage_id = c.stage
                           JOIN workflow_versions wv ON wv.id = c.workflow_version_id
                         WHERE c.id = w.card_id AND c.status='queued' AND c.claim_id IS NULL
                           AND (st.environment='project' OR ${TEST_DEPLOY_STAGE})
                           AND ${WAITER_STILL_DUE})
         OR (w.env_id IS NOT NULL AND EXISTS (...unchanged...))`,
  );
}
```

Update the doc comment of `pruneEnvWaits` (it names only the `'project'` stage). Nothing else changes: `noteEnvWaitIn`,
`startTestRunIn`, `envFullFor` and the default workflow path stay as they are. No migration and no new dependency.

### New server test file

`apps/server/test/test-env-wait-notes.test.ts`. Use a new file so that `test-env-limit-wait.test.ts` stays unchanged.
Copy its set-up block: the lean `createWorld({ project: { workflowKey: 'code' }, lean: true, integrationTests: 'off' })`,
`connectRunner({ capabilities: ['runs:1','runs:2','runs:3'] })`, `leanPipeline`, `freshKeepDevops`, `hireLeanTeam`,
`setMax`, `pass`, `status`, `envOf`, `waitRow`, `desk`, `requests`, `cardInTestDeploy`, `workabilityOf`. The helpers
are local to that file; copy them rather than moving them (moving them would change the existing file). A helper that
counts notes:

```ts
const waitNotes = async (cardId: string) =>
  q(`SELECT body FROM thread_messages WHERE thread_id=$1 AND body LIKE '%waits for a free test environment%' ORDER BY created_at`, [cardId]);
const ack = async (envId: string) => {           // the runner accepted run.start
  const f = (await r.waitFor('command', (x) => x.command === 'run.start' && x.payload.envId === envId)) as any;
  r.send('command.result', { commandId: f.commandId, ok: true, result: { ok: true } });
  await r.barrier();
};
```

**Test 1: env_limit branch of runProblemEvents (AC1).**
1. `setMax(2)`. `a = cardInTestDeploy()`, `pass()`; `status(envA,'healthy',{sources:[{repoId,commit:SHA1}]})`, `pass()`,
   wait until A is in stage `test`.
2. `c = cardInTestDeploy()`, `pass()`: C has its environment (`requested`), so C now holds a slot.
3. Record `requests(a.id).length`. `setMax(1)`.
4. `start = p.next('Tess')`, `p.startShift(r, start, SHA1)`,
   `r.rejected(start.shiftId,'environment_not_ready',{detail:'gone',environment:{problem:'run_failed',detail:'gone'}})`.
   Wait until the shift has ended (same `until` as `rejectRunFailed`).
5. Assert:
   - a thread message on A contains `waits for a free test environment` **and** `c.ref` (the holders, as
     `noteEnvWaitIn` writes them); and a message contains `runs its limit of test environments`;
   - `desk(a.id)` is empty; `requests(a.id).length` is unchanged; there is no `TestEnvironmentParked` event for A;
   - `cardRow(a.id)` matches `{ stage: 'test', status: 'queued', claim_id: null, park_problem: null }` and `env_parks` is 0;
   - `waitRow(a.id)` matches `{ env_id: null, env_limit: 1 }`; `workabilityOf(a.id).reason` contains
     `Waits for a free test environment`;
   - a `run.stop` was sent for A's old environment.
6. Optional, recommended: it shows "back in the queue" end to end. Report A's old environment `stopped`, cancel C and
   report its environment `stopped`, then `pass()`: A has a new environment (`requested`) with no Desk item.

**Test 2: custom workflow, one note per wait (AC2, AC3).**

Clone the card's workflow version (the pattern of `server-stage-starvation.test.ts` `serverStagesWorkflow`). Trap: that
helper copies only some `workflow_stages` columns, so `environment` and `env_strict` fall back to their defaults. Copy
**all** columns (`fallback_role, environment, env_strict` included) and then turn off only `test_deploy`:

```ts
async function customTestDeployWorkflow(baseId: string): Promise<string> {
  const base = (await q('SELECT * FROM workflow_versions WHERE id=$1', [baseId]))[0];
  const def = structuredClone(base.definition);
  const td = def.stages.find((s: any) => s.id === 'test_deploy');
  td.environment = 'none';                       // the custom stage does not declare the project environment
  const id = randomUUID();
  await q(`INSERT INTO workflow_versions (id, org_id, key, version, name, department, definition, status, created_at)
           VALUES ($1,$2,$3,1,$4,$5,$6,'active',now())`,
          [id, base.org_id, `custom-td-${id.slice(0, 8)}`, base.name, base.department, JSON.stringify(def)]);
  await q(`INSERT INTO workflow_stages (workflow_version_id, stage_id, ordinal, kind, claim_role, senior_only, column_key, fallback_role, environment, env_strict)
           SELECT $1, stage_id, ordinal, kind, claim_role, senior_only, column_key, fallback_role, environment, env_strict
             FROM workflow_stages WHERE workflow_version_id=$2`, [id, baseId]);
  await q(`UPDATE workflow_stages SET environment='none' WHERE workflow_version_id=$1 AND stage_id='test_deploy'`, [id]);
  return id;
}
```

(Check the real column list of `workflow_stages` against `projections/catalogue.ts:10` and copy every column that
projection writes.)

1. `setMax(1)`. `a = cardInTestDeploy()`, `b = cardInTestDeploy()`. Move both to the clone:
   `UPDATE cards SET workflow_version_id=$clone WHERE id = ANY($1)` (same stage id `test_deploy`). Assert
   `stageEnvironmentOf` for B's card row is `'none'`.
2. `pass()`: A gets its environment, B waits. Record `since0 = waitRow(b).since`.
3. Run 4 more passes, advancing the clock a minute between them. Assert `waitNotes(b)` has length **1** and
   `waitRow(b).since` still equals `since0`. **Before the fix this fails** (5 notes, `since` moves). The builder runs
   the test without the fix first and records the count in the handoff.
4. End the wait: cancel A, `pass()`, report A's environment `stopped`, `pass()`. B now has an environment;
   `ack(envB.id)`, and `waitRow(b)` is gone.
5. New wait: insert a live manual environment on the workstation with `expires_at` one hour ahead, so
   `freeStaleSlotsIn` does not stop it (see the `INSERT INTO run_environments ... 'manual'` in the GWP-673 test).
   Report B's environment `stopped`, then `pass()`: B waits again.
   Run 3 more passes. Assert `waitNotes(b)` has length **2** in total, and the second names `a manual run of <KEY>`.
   As an alternative for step 5, use a third card C with `setMax(2)` then `setMax(1)`, as in Test 1.
6. No Desk item for B (`desk(b.id)` is empty) and B is never `failed` or `blocked`.

**Test 3 (sibling guard, default workflow, AC4).** The default-workflow single-note case is already pinned by
`test-env-limit-wait.test.ts` test 1. Run that file unchanged; add no copy of it.

### E2E scenario (written by the tester, not the builder)

`e2e/tests/test-env-limit-wait.spec.ts`, and a project `{ name: 'test-env-limit-wait', testMatch:
'test-env-limit-wait.spec.ts', dependencies: ['auth'] }` in `e2e/playwright.config.ts`. Serial, modelled on
`test-loop.spec.ts` / `workability.spec.ts`:

1. Set-up: a user, a pairing code, `pairRunner` into `paths.runnerHome('test-env-limit')`. Before the first start,
   write `maxRunEnvironments: 1` into that runner's `config.json`. `addRepoRoot`, `startRunner`. Do **not** grant DevOps:
   the environments must stay live, waiting for the DevOps engineer, and must not fail on their own. Then create the
   project on the toy repo, `integration-tests` `{ mode: 'local' }`, manual QA off, and hire a tester with runtime `mock`.
2. After the runner is connected:
   `UPDATE workstation_capabilities SET capabilities = array_append(capabilities,'runs:3') WHERE workstation_id=$1 AND NOT ('runs:3' = ANY(capabilities))`
   (a mock runtime never announces it; see Finding 3). Assert `max_run_environments` is 1 (from the hello).
3. Two cards on the lean `code` workflow, put straight into `test_deploy` with `q`. No agent shifts are needed before
   Test deploy, because Test deploy never rebases. Set `status='queued'`, `claim_id=NULL`, `repo_id`,
   `home_workstation_id`, `head_sha` = the toy repo's main commit, `worktree_path` (any existing path, unused with
   `noRebase`), `branch_name='main'` (the runner checks out the source branch), and `queued_at` A before B.
4. Wait until A has a live `run_environments` row on the runner (state not `stopped` or `failed`; the runner's own
   `run.status` moves it from `requested`). Then wait until B has a `test_env_waits` row and no environment. On the
   board, B's `workability-warning` contains `Waits for a free test environment` and A's ref, and B's thread has exactly
   one `waits for a free test environment` note. Nothing on the Desk for either card.
5. Stop A's environment the way a person would: cancel card A through the API. The sweep stops its environment, and
   the runner reports `stopped`. Make no other call.
6. Within the dispatcher's normal interval (allow 60 s) B has its own live environment. Its wait row is gone and there
   is still no Desk item.
7. Clean-up (`afterAll`): cancel B, wait until both environments are `stopped` (or `run.stop` them through the
   environment API), and stop the runner.

If any part needs what a shift sandbox does not have (it starts a real runner and real worktrees), the tester keeps the
project out of shift runs the way `e2e/playwright.config.ts` already does (`OUTSIDE_SHIFT` is built from
`DOCKER_PROJECTS` and `LOCAL_APPROVAL_PROJECTS`; add the project to the fitting list, or a new list with its own reason),
commits it, and it runs on devbox after the build
(AC6). The result is noted on the card and does not block it.

## Risks

- **The SQL condition matches too much.** It keeps a row only while the card is queued and unclaimed in a
  `test_deploy` server stage, which is exactly where `testDeployPass` will call `startTestRunIn` again. The other prune
  conditions (`WAITER_STILL_DUE`, final `env_id`) are unchanged. Paused project and tests-off still prune (the GWP-673
  test "a waiter the passes no longer pick up" covers it).
- **Cost.** `pruneEnvWaits` gets one more join, and the JSON containment is evaluated only for waiter rows (a handful).
- **Overlap with GWP-694** (dispatcher `shiftLoad` / pass order): it does not touch `pruneEnvWaits` or
  `test-environments.ts`; no conflict expected.
- **E2E `runs:3` override:** the override is in the test only, and a reconnect (a new hello) would remove it. The spec
  must not restart the runner. If a later runner change makes mock runners announce `runs:3`, the UPDATE becomes a
  no-op.
- **Suite time:** one new server file of about 3 tests through the lean pipeline. Expect it to take 2-4 minutes,
  similar to the GWP-673 file.

## Acceptance criteria -> design

| AC | Where |
| --- | --- |
| AC1 run_failed at the limit: message naming holders, no Desk item, back in the queue | Test 1 (`test-env-wait-notes.test.ts`); the card stays in stage `test`, queued (Finding 1) |
| AC2 custom workflow, several passes, exactly one note | Test 2 steps 1-3 |
| AC3 a new wait adds exactly one more note | Test 2 steps 4-6 |
| AC4 fix only in apps/server; GWP-673 test unchanged and green | `pruneEnvWaits` change only; `test-env-limit-wait.test.ts` is not edited and is run |
| AC5 e2e: real runner, limit 1, two cards, the second waits with its reason and starts by itself | `e2e/tests/test-env-limit-wait.spec.ts` (tester) |
| AC6 e2e outside the shift runs on devbox, non-blocking | `OUTSIDE_SHIFT` entry, noted on the card |
| AC7 full apps/server suite passes | builder runs the new file, the GWP-673 file and the suite (as the sandbox allows; see GWP-365 on suite time) |
