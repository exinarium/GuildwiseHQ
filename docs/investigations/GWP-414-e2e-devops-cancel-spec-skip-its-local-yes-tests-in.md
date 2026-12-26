# GWP-414: devops-cancel spec skips its local-yes tests inside an agent session

## Question

`e2e/tests/devops-cancel.spec.ts` gets around the runner's rule that the local approval settings are never written from
an agent session by blanking `AOM_SHIFT_ID` / `AOM_SHIFT_TOKEN` for the runner it drives. How should it instead skip
the tests that need a local approval, the way `devops.spec.ts` and `hygiene.spec.ts` already do, without changing
anything outside a session?

## Findings

1. **The workaround is a single constant.** `devops-cancel.spec.ts:511`:

   ```ts
   const OWN_TERMINAL = { AOM_SHIFT_ID: '', AOM_SHIFT_TOKEN: '', AOM_RUNNER_POLICY_DIR: POLICY };
   ```

   It is used in four places: the env of `runnerCli` (line 514) and `startRunner(OWN_TERMINAL, HOME)` at lines 558,
   762 and 915. No other spec file and no `beforeAll`/`beforeEach` touches the shift variables. The comment block at
   lines 506-509 describes the workaround ("its session variables are cleared") and has to be rewritten.

2. **The shared condition and reason already exist** in `e2e/support/env.ts`:
   - `IN_AGENT_SESSION` (line 333): `!!(process.env.AOM_SHIFT_TOKEN || process.env.AOM_SHIFT_ID)`
   - `LOCAL_APPROVAL_REASON` (line 339)

   `devops.spec.ts` (line 6) and `hygiene.spec.ts` (lines 12-13) import both and call
   `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` as the first statement of each affected test body. So no move to
   a shared helper is needed and `env.ts` / `runner.ts` stay untouched (requirement 2's "move" clause does not apply).

3. **`POLICY` equals the default policy folder.** `POLICY = \`${HOME}-policy\`` and `runnerPolicyDir(HOME)` in
   `support/runner.ts:26` is the same string; `runnerEnv` sets `AOM_RUNNER_POLICY_DIR: runnerPolicyDir(home)` before
   spreading `extra`. So `startRunner(OWN_TERMINAL, HOME)` minus the shift keys is exactly `startRunner({}, HOME)`,
   which the setup test (line 168) already uses.

4. **Outside a session the change is behaviour-neutral.** The runner's guard (`apps/runner/src/policy/integrity.ts:136`)
   is `if (env.AOM_SHIFT_TOKEN || env.AOM_SHIFT_ID)`: an empty string and an unset variable are both falsy. On an owner
   workstation or in CI (no `AOM_SHIFT_*`), blanking them did nothing, so removing the blanking changes nothing there.

5. **Which tests need a local yes.** Three tests write local approval settings or need a DevOps grant on the
   workstation:

   | Line | Test | Why it needs a local yes |
   |------|------|--------------------------|
   | 540 | `AC1/AC3/AC6/AC7: a request held on the workstation: ...` | `runnerCli('devops', 'grant', ...)` writes the grant; then waits for `held devops.task` (only happens with DevOps granted) and runs `guildwise-runner deny` |
   | 664 | `a held request blocks only itself: ...` | relies on the grant from 540; waits for holds on the workstation |
   | 749 | `a DevOps request grouped with an environment step ...` | relies on the grant from 540 (grouped holds); `runnerCli('deny', env.id)` at the end |

   Inside a session without the workaround, 540 would fail at the grant (the runner refuses the write) and 664/749 would
   time out waiting for holds that never come. All three are skipped together.

   The other nine tests need no local approval and keep running in every environment: five API tests, `setup` (161),
   `AC1/AC6` (221), `AC4/AC5` (284), `AC2/AC3` (336), `AC8` (372), and four `@ui` tests, `@ui AC8` (424),
   `@ui AC2` list (437), `@ui AC1` Desk (461), `@ui AC2` card page (485). (The planning note said "five @ui tests"; there
   are four, and nine in total.) They already cope with an ungranted workstation (`waitsForYes` accepts a parked/queued request; `@ui AC1` has a
   branch for "no Desk item"). The GWP-183 tester run (ledger 37fcff0b) passed them inside a session.

6. **Test count: 12 vs 13.** The spec has 12 top-level `test()` calls. The "13" in the ledger (GWP-183, "43 + 13 tests")
   is the run with dependencies: the `devops-cancel` project depends on `auth` (`playwright.config.ts:76`), and
   `auth.spec.ts` has one test. So: with `--no-deps` expect 12; with dependencies expect 13.

7. **Serial mode is fine.** The file is `test.describe.configure({ mode: 'serial' })`. A `test.skip(...)` inside a body
   marks that test skipped, not failed, so the later serial tests still run (devops.spec and hygiene.spec rely on the same
   behaviour). The skipped tests are the last three in the file, so nothing after them depends on them. `afterAll`
   (`killRunner`) is unaffected.

## Options

| Option | Verdict |
|--------|---------|
| A. Per-test `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` in the three bodies, imports from `env.ts`, drop `OWN_TERMINAL` | **Recommended.** Same mechanism as devops/hygiene, nine tests unaffected, no helper changes. |
| B. `test.describe` around the three tests with a describe-level skip | Rejected: the card forbids describe-level skips and it changes the file structure for no gain. |
| C. Add the spec to `LOCAL_APPROVAL_PROJECTS` in `playwright.config.ts` | Rejected: skips the whole project, hiding the nine tests that need no local approval. |
| D. Move the condition into a new helper | Not needed: `env.ts` already is the single definition. |

## Design (option A)

One file changes: `e2e/tests/devops-cancel.spec.ts`. No product code, no `env.ts` / `runner.ts` / config change.

1. **Import** (line 14):

   ```ts
   import { ADMIN, BASE_URL, IN_AGENT_SESSION, LOCAL_APPROVAL_REASON, paths, runEmail } from '../support/env.ts';
   ```

2. **Remove `OWN_TERMINAL`** and give `runnerCli` the policy folder directly:

   ```ts
   const POLICY = `${HOME}-policy`;
   const runnerCli = (...args: string[]) =>
     execFileSync('node', [paths.runnerBin, ...args], {
       env: { ...process.env, AOM_RUNNER_MOCK: '1', AOM_RUNNER_HOME: HOME, AOM_RUNNER_POLICY_DIR: POLICY },
       encoding: 'utf8',
     });
   ```

   (Optional, equivalent: use `grantDevops(HOME, { orgId, agentId })` from `support/runner.ts` for the grant at line
   557, which also carries the owner-terminal guard. Keep `runnerCli` for `deny`, which has no helper. Either is fine;
   keep the diff small.)

3. **Plain `startRunner`** at lines 558, 762 and 915: `startRunner({}, HOME)` (same as the setup test at line 168).

4. **Rewrite the comment** at lines 506-509 so it no longer says the variables are cleared, e.g.:

   ```ts
   // The workstation grants DevOps locally; the mock runtime has no safety box, so every DevOps request is held on the
   // workstation for a local yes (`held devops.task ...`). Its own policy folder keeps the grant out of other specs.
   // The person at the workstation runs these commands in their own terminal. The runner never writes its local approval
   // settings from an agent session, so these tests are skipped there.
   ```

5. **Skip per test**: as the first statement of the bodies of the tests at lines 540, 664 and 749 (for 749, before
   `test.setTimeout(300_000)`):

   ```ts
   test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON);
   ```

   No other line of those tests changes; no assertion is touched.

## Acceptance criteria mapping

| Criterion | How |
|-----------|-----|
| No clearing/override of `AOM_SHIFT_ID` / `AOM_SHIFT_TOKEN` | `OWN_TERMINAL` removed; `grep -n "AOM_SHIFT" e2e/tests/devops-cancel.spec.ts` returns nothing |
| Local-yes tests skipped in a session with `LOCAL_APPROVAL_REASON` | `test.skip(IN_AGENT_SESSION, LOCAL_APPROVAL_REASON)` in 540, 664, 749 |
| One shared definition | Imported from `e2e/support/env.ts`; no new constant or string in the spec |
| Other tests still run and pass in a session | The nine other tests are not changed; they passed in a session before (ledger 37fcff0b) and never used `OWN_TERMINAL` |
| Outside a session same count, none skipped | `IN_AGENT_SESSION` is false; blanked vs unset variables are equivalent for the runner (finding 4). 12 with `--no-deps`, 13 with deps (finding 6) |
| devops.spec / hygiene.spec unchanged | Not edited; `env.ts` not edited |
| No files outside `e2e/` | Only the spec (plus this report under `docs/`) |

## Verification

- `grep -n "AOM_SHIFT" e2e/tests/devops-cancel.spec.ts` → no match.
- E2E typecheck (`tsc --noEmit` in `e2e`) and the repository's lint/format on the spec.
- In a tester shift: `pnpm -C e2e exec playwright test tests/devops-cancel.spec.ts --no-deps` → 3 skipped (with the
  reason), 9 passed. Then `--project=devops --project=hygiene --no-deps` and compare with the known pattern (GWP-165 /
  GWP-183 limits stay as they are).
- Outside a session (owner or DevOps): the same devops-cancel run → 12 passed, 0 skipped (13 with the `auth`
  dependency).

## Risks

- **Low.** The change only removes a no-op (outside a session) and adds skips that are false outside a session.
- The three local-yes tests are no longer exercised in tester shifts; they need an outside-session run, like the other
  local-approval specs (ledger f44f402e).

## Out of scope (follow-ups)

- `e2e/tests/storage-vault.spec.ts:16` repeats the session condition inline instead of importing `IN_AGENT_SESSION`.
  `support/runner.ts:77,84` also repeat it inside the owner-terminal guards. The card limits the "defined once" rule to
  the three specs, so these are left for a separate small cleanup.
- `e2e/support/runner.test.ts` sets `AOM_SHIFT_ID` inside a unit test of the guard itself; that is a legitimate test of
  the refusal and stays.
