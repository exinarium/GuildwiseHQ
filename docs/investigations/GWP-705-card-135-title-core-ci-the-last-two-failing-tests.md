# GWP-705: the last two failing core CI tests on development

## Question

The full core CI run of 25 December on development (run 51774355562, commit b662743ed) has two failing tests:

1. `apps/server/test/desk-levels.test.ts`, "lists every sub-kind the server creates in the table":
   `merge_check_paused` has no row in `DESK_SUBKIND_LEVEL`.
2. `apps/runner/test/devops-no-loop.test.ts`, "is held for a local yes even with the organization tool policy and a
   repository with no stack": it waits for a hold that no longer comes.

What is the right fix for each one, without changing product behaviour (in particular GWP-667 and the Strict hold for
installs)?

## Findings

### 1. Desk level of `merge_check_paused`

- The sub-kind is created by `pausedDeskItem` in `apps/server/src/commands/merge-check-queue.ts:994`
  (`MERGE_CHECK_PAUSED_SUBKIND = 'merge_check_paused'`, line 932). The item has kind `escalation`, one option
  `fixed` ("It is fixed: test again"), is not blocking, and its body says "nothing lands untested". Its answer
  (`laneResumedEvents`, also used by `commands/desk.ts:305`, `commands/escalation.ts:726` and the CEO's
  `ceo/actions.ts:404`) only resumes the merge-check lane: the waiting cards are tested again.
- `deskLevelOf` (`packages/shared/src/desk/levels.ts:316`) reads only `DESK_SUBKIND_LEVEL` for a sub-kind. With no row,
  an `escalation` with an unknown sub-kind falls to `unlisted`, which is **passkey**. So today the item is passkey only
  by the fail-safe default, not by a decision.
- The server completeness test finds the sub-kind through the `_SUBKIND\s*=\s*'...'` pattern on the server constant.
  A row in the table is all it needs.
- No companion list needs a row: `STEP_UP_APPROVALS` holds approvals that grant rights only (`devops`,
  `platform_grant_request`); `DESK_LEVEL_TEXT` is keyed by reason, not sub-kind; `packages/shared/test/desk-levels.test.ts`
  lists no sub-kinds. `requiresPasskey` (`commands/desk-passkey.ts:65`) applies only to `approval` items, so the level
  change does not alter how the item is answered on the server.
- What the level changes: the Desk shows "Routine" with the routine sentence, and routine items can be answered from
  a notification (`push/desk-actions.ts:71`), like the other retry items.

Comparison with the other items about a broken environment (all in `levels.ts`):

| Sub-kind | Kind | What the answer does | Row |
| --- | --- | --- | --- |
| `DESK_SUBKIND.testEnvironment` (`commands/testing.ts:436`) | escalation | "Fix the environment, then resolve; the card returns to the Test queue" | `retry` |
| `ci_blocked` (`CI_BLOCKED_SUBKIND`, `delivery/ci-gate.ts:166`) | alert | Run CI now | `retry` |
| `DESK_SUBKIND.handoffCheckBroken`, `flakySuite`, `runStopTimeout`, `loopBackoff` | various | run again | `retry` |
| `DESK_SUBKIND.environmentProblem` | question | a free answer to a DevOps question | `question` |
| `DESK_SUBKIND.environmentAttention` | escalation | sign-in / access to a service | `secret_access` |
| `merge_check_paused` (new) | escalation | "It is fixed: test again" (the lane resumes; nothing lands untested) | **`retry`** |

`merge_check_paused` has the same shape as `test_environment` (escalation, "fix the environment, then go on") and
`ci_blocked` (the only effect is that a test run happens again). It is not a free-text question (`environment_problem`)
and it grants no access (`environment_attention`). The merge itself still goes through its own gates after the
re-test, so `merge` is not the right reason either. **Level: `retry` (routine).** This is the same level as the
compared items, neither stricter nor looser than them. (It is looser than today's accidental fail-safe passkey; that
is the point of giving it a real row.)

### 2. The Strict hold test in `devops-no-loop.test.ts`

- The test (`apps/runner/test/devops-no-loop.test.ts:210-232`) sends `env.ensure` with `allowInstall: true`,
  `toolPolicy: 'trusted'` and `orgId`, on the repository from `makeRepo()` (`test/helpers.ts:93`: a README and one test
  file, no stack).
- The policy from `granted()` sets no `trustProfile` and no `toolInstall`; `profileOf` defaults to `strict`
  (`policy/trust-profile.ts:35`). `FileAuthority` has no `autoApprove`. So the gate returns `envEnsureHold`
  (`policy/gate.ts:396`) and the runner goes to `holdEnvPlanned` (`runner.ts:5024`).
- `holdEnvPlanned` plans the check (`planEnv` -> `planEnvironment`, `toolchain/ensure.ts:300`). Since GWP-667,
  `envPlanHold` (`policy/env-plan.ts`) returns `nothingToApprove: true` when setup is done, the plan has no error, the
  **raw** plan has no actions and nothing is held; the runner then runs the check with an empty approved set
  (`runner.ts:5174-5195`). A no-stack repository plans nothing, so no hold comes. The test describes the old behaviour.
- A repository with a `package.json` is detected as the `node` stack (`toolchain/stacks.ts:268`); its `deps` step is
  `npm install` (or the lockfile's manager). `planInstall` (`policy/installs.ts:40`) is pure for npm, so the plan always
  has a `deps.install` action, whatever the node tool probe finds. Under Strict every plan action is held
  (`envPlanHold`: `if (!opts.standard) actions.push(a)`), and `toolsByManager` only moves `tool.install` actions out of
  the held list, never `deps.install`. So the hold must come, and nothing installs before a yes.

**Verified by a throwaway prototype** (run outside the repository, in my scratch folder, against this worktree's
`apps/runner` source; nothing of it is committed):

- Strict, `toolPolicy: 'trusted'` + `orgId`, repository with `package.json` and `package-lock.json` committed and pushed
  before `startHarness`: `approvals.held` lists one `env.ensure` item whose only action is
  `deps.install` with `command: 'npm install --ignore-scripts --git=git'`, `repo` = the test remote,
  `scripts: 'script-free'`; no `command.result` for the command and no `node_modules` in the clone after 500 ms.
  (~2 s.)
- Same profile and policy, `makeRepo()` (no stack): no `env.ensure` held record, the `approvals.held` messages list no
  `env.ensure` item, and `command.result` arrives with `ok: true`, `result.state: 'ready'`, summary
  "Ready: no toolchain to prepare (no known stack found in the repositories)". (~1.5 s.)

So the Strict hold for installs works: **no product fault**. The current test also fails the same way locally
(timeout waiting for `approvals.held`), which matches CI.

Notes for running locally: the runner tests refuse to write the policy inside an agent session
(`assertNotAgentSession`), so run them with `env -u AOM_SHIFT_TOKEN -u AOM_SHIFT_ID`. The server suite's global setup
needs its Postgres (127.0.0.1:5433); without it, `apps/server/test/desk-levels.test.ts` cannot start locally and is
left to CI (or ask DevOps for the test database).

## Options considered

### Runner test, case with something to install

- **A. Real repository fixture, real planner (recommended).** Commit `package.json` + `package-lock.json` in the test
  repository, let the runner plan it. This is what the card asks ("give the repository something to install") and it
  proves the end-to-end path gate -> plan -> `envPlanHold` -> held record. Deterministic: the `deps.install` action does
  not depend on whether Node is installed. To keep the node tool probe from reaching the network (release metadata),
  pass an offline `userInstallDeps` (`fetchText` / `download` that throw) in the runner options; then the tool part is
  a plan problem and never an action, and the run is fast.
- B. Stub `planEnv` / `ensureEnv` as `env-plan-runner.test.ts` does. Deterministic, but it no longer tests a repository
  with something to install, and `env-plan-runner.test.ts` already covers the stubbed paths. Rejected.
- C. A `pnpm-lock.yaml` instead of `package-lock.json`. Works too, but adds a `node-pnpm` tool need; npm keeps the
  fixture minimal. Either is fine; npm is recommended.

### Runner test, case with nothing to install

Keep today's setup (`makeRepo()`, Strict, organization tool policy) and the real planner and run: assert no hold and
the `command.result`. No stubbing is needed; the real run finishes in about 1.5 s.

## Recommendation and design

### Files

1. `packages/shared/src/desk/levels.ts` (product table; one line)
   In the `// ---- retries inside the private space` block, after `ci_blocked`:

   ```ts
   merge_check_paused: 'retry', // MERGE_CHECK_PAUSED_SUBKIND (server): It is fixed: test again
   ```

   Same style as the other server-only rows (value written as a string, the server constant named in a comment).
   No other list changes.

2. `packages/shared/test/desk-levels.test.ts`: no change needed. Optional, and better placed in
   `apps/server/test/desk-levels.test.ts` in the existing "a retry" test (it already checks `ci_blocked`):

   ```ts
   expect(deskLevelOf(rowFacts('escalation', 'merge_check_paused'))).toEqual({ level: 'routine', reason: 'retry' });
   ```

   That pins the chosen level so a later edit cannot move it silently.

3. `apps/runner/test/devops-no-loop.test.ts`, the last `describe` (lines 210-232). Rename the describe to
   "an environment check under the Strict profile with the organization tool policy" and replace its one test by two:

   ```ts
   // a sketch for the builder: names and helpers as in the file
   const offline = {
     fetchText: async () => { throw new Error('no network in tests'); },
     download: async () => { throw new Error('no network in tests'); },
   };
   function ensureCheck(h: Harness, commandId: string) {
     h.server.send('command', {
       commandId,
       command: 'env.ensure',
       payload: {
         requestId: uuidv7(), projectId: uuidv7(),
         repos: [{ repoId: uuidv7(), name: 'toy', remoteUrlNormalized: h.repo.remoteNormalized }],
         access: { allowInstall: true, allowDocker: false, allowedPaths: [], sudo: false },
         toolPolicy: 'trusted', orgId: ORG,
       },
     });
   }

   it('is held for a local yes when the repository has dependencies to install, and installs nothing before it', async () => {
     const repo = makeRepo();
     writeFileSync(join(repo.clone, 'package.json'), '{"name":"toy","version":"1.0.0","private":true}\n');
     writeFileSync(join(repo.clone, 'package-lock.json'),
       '{"name":"toy","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"toy","version":"1.0.0"}}}\n');
     sh(repo.clone, 'git', ['add', '-A']);
     sh(repo.clone, 'git', ['commit', '-m', 'npm manifest']);
     sh(repo.clone, 'git', ['push']);
     const a = granted();
     expect(profileOf(a.store.get())).toBe('strict');
     h = await startHarness({}, { authority: a.authority, policyDir: a.dir, approvalsPollMs: 50, userInstallDeps: offline }, repo);
     const commandId = uuidv7();
     ensureCheck(h, commandId);
     await h.server.waitFor('approvals.held', (m) => m.items.some((i) => i.kind === 'env.ensure'));
     const held = new HeldStore(a.dir).list().filter((r) => r.kind === 'env.ensure');
     expect(held).toHaveLength(1);
     // exactly the dependency install waits for the yes (tool installs go to the tool manager)
     expect(held[0]?.actions?.map((x) => x.kind)).toEqual(['deps.install']);
     expect(held[0]?.actions?.[0]?.fields).toMatchObject({ repo: repo.remoteNormalized, command: expect.stringMatching(/^npm install/) });
     await new Promise((r) => setTimeout(r, 300));
     expect(h.server.of('command.result').filter((m) => m.commandId === commandId)).toEqual([]);
     expect(existsSync(join(repo.clone, 'node_modules'))).toBe(false);
   });

   it('runs without a hold when the repository has no stack (nothing to install, no folder: GWP-667)', async () => {
     const a = granted();
     h = await startHarness({}, { authority: a.authority, policyDir: a.dir, approvalsPollMs: 50, userInstallDeps: offline });
     const commandId = uuidv7();
     ensureCheck(h, commandId);
     const res = await h.server.waitFor('command.result', (m) => m.commandId === commandId);
     expect(res).toMatchObject({ ok: true, result: { state: 'ready' } });
     expect(new HeldStore(a.dir).list().filter((r) => r.kind === 'env.ensure')).toEqual([]);
     expect(h.server.of('approvals.held').some((m) => m.items.some((i) => i.kind === 'env.ensure'))).toBe(false);
   });
   ```

   New imports: `existsSync`, `writeFileSync` (`node:fs`), `join` (`node:path`), `profileOf`
   (`../src/policy/trust-profile.ts`), `makeRepo`, `sh` (`./helpers.ts`), and the `Harness` type is already imported.
   Write the manifest files in the clone, commit and push before `startHarness`, and pass the repository as the third
   argument so the runner's repository scan sees it from the start. No helper file needs a change.

### Not touched

`apps/runner/src/**` (policy `authority.ts`, `held.ts`, `store.ts`, `env-plan.ts`, `gate.ts`, `runner.ts`,
`toolchain/*`), `apps/server/src/**`, `apps/server/test/desk-levels.test.ts` (unless the optional pin above is added),
E2E specs. GWP-667 behaviour is unchanged; this card changes one table row and one runner test file.

### Risks

- The node tool probe differs by machine (Node ready or not). The assertions do not depend on it: the held actions are
  `['deps.install']` either way, because tool installs are left to the tool manager under the organization tool
  policy, and with the offline installer a missing Node is only a plan problem. Do not assert on `ranWithout`.
- `fields.repo` is the normalized remote; compare with `repo.remoteNormalized` (the same function made both), not
  with the origin path.
- Routine level for `merge_check_paused` lets the owner answer it from a notification. Its only effect is a re-test of
  the queue, the same as `test_environment` and `ci_blocked`.
- Fault rule: if, while building, the first test shows a `command.result` or a `node_modules` before a yes, that is
  a product fault in the Strict hold: stop and report it on the card, do not weaken the test. The prototype showed no
  such fault.

## Acceptance criteria mapping

| Criterion | Covered by |
| --- | --- |
| Row for `merge_check_paused` at the level of the other broken-environment items; the card says which | `levels.ts` row `retry`; compared with `test_environment`, `ci_blocked` (retry), and ruled out `environment_problem` (question) and `environment_attention` (secret_access); see the table above |
| `apps/server/test/desk-levels.test.ts` passes | the row makes "lists every sub-kind the server creates in the table" pass (needs the server test DB; else CI) |
| All `packages/shared` suites pass | no test lists sub-kinds; `desk-levels.test.ts` passes today and the row adds no reason |
| Strict + organization tool policy + something to install: held for a local yes | test 1 (npm manifest, one `deps.install` held, no result, no `node_modules`) |
| Same profile and policy, no stack: no hold, the check runs | test 2 (`command.result` ok, `state: 'ready'`, no `env.ensure` hold) |
| No product code in `apps/runner` changed; GWP-667 unchanged | only the test file changes in `apps/runner`; the prototype shows the hold works, so no fault to report |
| Core CI "Server tests" and "Runner tests" green after the merge | the two failures above are the only failing tests of run 51774355562 |

## Test plan for the builder

1. `pnpm --filter @aom/shared test` (or vitest with `--root packages/shared`).
2. `apps/server/test/desk-levels.test.ts` with the server test database (CI if it is not available locally).
3. `env -u AOM_SHIFT_TOKEN -u AOM_SHIFT_ID node_modules/.bin/vitest run --root apps/runner test/devops-no-loop.test.ts`:
   all tests of the file green.
4. The full `apps/runner` unit suite once, in the foreground, to check nothing else moved.
