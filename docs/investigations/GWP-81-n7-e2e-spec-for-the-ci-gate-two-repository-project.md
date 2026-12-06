# E2E spec for the CI gate: two-repository project, UAT blocked then resumed

## Question

How should one Playwright spec in `e2e/tests/` cover the automatic CI gate (`checksPassed: ci`, hold and resume) end to end
for a project whose deployed repository (`hosting`) carries a second project repository (`core`) as a git submodule? The
spec has to:

- answer `repo.commit.probe` (with submodule pins) and `ci.run` from a scripted workstation, with the answer chosen by
  each test step;
- prove the hold, the single Desk item, its update, the release and the "CI passes again" close;
- prove that an environment without CI deploys and writes no `ci_runs` row;
- change nothing outside `e2e/`, use no network, no real remote, no real CI execution and no model tokens.

## Findings

### How the gate behaves (read, not changed)

- `requestDeployRun` (`apps/server/src/delivery/runs.ts` ~l.896-1045): for an environment whose gate requires CI it reads
  the submodule pins of the deploy commit once (`ensureCiCommitSet`, a live `repo.commit.probe` with `submodules: true`,
  cached in `commit_submodule_pins`), evaluates the gate, and when only CI is missing it creates the run in status
  `waiting_ci` (response `runs[0].status === 'waiting_ci'`) and asks for the CI runs (`afterCiHold` -> `requestCiRuns`,
  one `ci.run` runner command per repository and commit, trigger `auto`). No `deploy.exec` command is sent while it waits.
- A newer request for the same environment cancels the older waiting run and creates a new one (`DeployRunCancelled`).
  A re-check of the same held run with the same commit reuses it.
- `onCiRunFinished` -> `reconcileCiHolds` (`ci-gate.ts` l.594-670) re-requests each held run with its own commit. When all
  results pass, the held run is reused and released (status `queued`, then the `deploy.exec` of the same run id and commit).
- Desk item (`refreshCiBlockNotice`, `ci-gate.ts` l.436-495): subject key `ci_blocked:<projectId>:<env>`, one open item per
  streak (`upsertDeskNotice` updates in place with `DeskItemUpdated`). While a newer commit is still pending the item is
  kept unchanged. When nothing waits any more and the newest run is not cancelled, the item is resolved with note
  `ciPassesAgainNote(refs)`, which is exactly `CI passes again` when no fix card exists
  (`packages/shared/src/delivery/ci-manual.ts` l.259). The note is not in the Desk DTO: it is only in the
  `DeskItemResolved` event payload (`events` table, `payload->>'note'`). This is how `apps/server/test/ci-hold.test.ts`
  checks it too.
- Desk title (`ciBlockedNotice`, `ci-gate.ts` l.371): `${projectKey}: ${envLabel} is blocked: CI fails in core on <sha7>`.
  The sha is the 7-character short sha. The Desk item data holds per failing repository: `repoName`, `commit`, `link`
  (`/p/<KEY>/environments#ci-core`) and the failing jobs with `name`, `summary`, `failingStep {name, command}` and
  `logTail`. The web block `CiBlockedBlock.tsx` renders them with test ids `desk-ci-blocked`, `desk-ci-repo`,
  `desk-ci-job` and `desk-ci-link` (text "Open the CI checks of core").
- Environment card (`EnvironmentCard.tsx` test id `env-card-<env>`) renders `CiHoldBanner.tsx` with test id
  `env-ci-<env>`. Its first line is exactly `Blocked: CI failing in core` while failing, `Waiting for CI checks` while
  pending.
- An environment without `ci` in its gate does none of this: no pin read, no `ci.run`, no `ci_runs` row
  (`needsCi` is false).

### Two mismatches between the card and the product

1. **Desk title: "UAT" vs "uat" (product bug, filed as a backlog suggestion).** `envLabelOf` (`ci-gate.ts` l.497) reads
   `environments[].label` from the stored recipe, but the recipe schema (`packages/shared/src/delivery/recipe.ts`,
   `RecipeEnvInput` / `normalizeRecipe`) has no `label`, and environment names are `[a-z0-9-]`. The label is therefore
   always null and the title uses the environment name: `CIG: uat is blocked: CI fails in core on abc1234`. The card's
   text `UAT is blocked: CI fails in core on <sha>` can never match. Per the card's constraints the spec keeps the exact
   text as a **known failure** that names the backlog item ("CI gate Desk title uses the environment name, never its
   label"), and asserts everything else about the item hard (see the scenario table).
2. **Scenario 5: "no ci.run for the hosting repository" cannot hold (requirement conflict, asked as a non-blocking
   question).** A git submodule pins core by commit inside the hosting tree, so a core fix needs a new hosting commit (the
   pin bump). The gate runs CI on every new commit ("a repository whose commit did not change keeps its result", help
   `#ci-gate`), so the product correctly sends `ci.run` for hosting at the new hosting commit too. Asserting "no hosting
   `ci.run`" would fail forever on correct behaviour, and filing it as a bug would be wrong. The design asserts the intent
   instead: in scenario 5 the workstation receives exactly two new `ci.run` commands, core at the fixing core commit and
   hosting at the pin-bump commit; and over the whole spec no (repository, commit) is ever run twice (hosting is never re-run
   on a commit that already has a result, core is not re-run on the failing commits). If the owner's answer chooses the
   literal assertion instead, add `expect(newHostingRuns).toHaveLength(0)` as a separate known-failure test.

### Why the workstation cannot be the plain mock runner

- The e2e suite runs the real server, the real built runner (`apps/runner/dist/aom-runner.mjs start --mock`, see
  `e2e/support/runner.ts`) and real local git origins (`ci-import.spec.ts`). The runner announces `ci-run:1` on Linux and
  runs `ci.run` for real in bubblewrap (`CiExecutor`). That is real CI execution, and nested bubblewrap does not work in
  tester shifts (ledger 7a8305a7: "nested bwrap fails ... ENOSPC"). The runner has no test hook for the CI executor, and
  the built runner is one bundle, so nothing can be swapped from outside.
- `scriptedReply` in `apps/runner/src/adapters/mock.ts` scripts chat replies only. The "mock script format" has nothing for
  `ci.run` or the commit probe.
- `ciRunWorkstation` (`ci-runs.ts` l.131) sends CI of a project with a local vault to the vault's own workstation only, and
  for a git vault to the newest connected capable workstation. A second, CI-only fake workstation next to the real runner
  is therefore either never chosen or chosen at random.
- `LocalAuthority.autoApprove` (`apps/runner/src/policy/authority.ts` l.20-24) is the runner's sanctioned "test doubles
  only" hook for held kinds; `deploy.exec` is held under the default policy until pinned (`gateDeploy`, `policy/gate.ts`).

## Options

| | A. Scripted runner host (recommended) | B. Protocol-level fake workstation | C. Real mock runner, real CI |
|---|---|---|---|
| What | An e2e-only entry that runs the product's own `RunnerHost` (mock mode, like `e2e/combined/support/scripted-runner-host.ts`) and replaces `runner.ciExec.run` on each Runner with a scripted answer; a test authority auto-approves `deploy.*` | A WebSocket client in the test process that pairs, says hello with the capabilities and answers every command itself (vault, `ci.write`/`ci.inspect`, `recipe.inspect`, probe, `ci.run`, `deploy.exec`) | `startRunner` as today, CI steps are tiny shell scripts in the fixture commits |
| Probe | Real `probeCommit` on real local origins with a real gitlink: the test step chooses the pins by the commits it pushes | Scripted | Real |
| `ci.run` | Scripted per (repository, commit), every received command logged | Scripted | Real execution in bubblewrap |
| Deploy | Real `deploy.exec`: real checkout, real submodule fill, a trivial recipe script | Faked result | Real |
| Product surface covered | Everything except the CI executor | Server only; the fake must re-implement vault, recipe and CI file hashing | Everything |
| Risk | A small host entry that mirrors part of `cli.ts start()` (drift); runs runner sources under `tsx` (already done by the combined harness) | Large fake (hashes, vault configure, delivery inspect, deploy result frames); `ws` is not an e2e dependency | Violates "no real CI execution"; bubblewrap fails in tester shifts |

**Recommendation: A.** It fakes exactly one thing (the CI executor's answer), keeps the real commit probe, vault, CI
checks approval, recipe, deploy checkout and submodule fill, and needs no product change. The probe answer is still
"chosen by the test step": each step pushes the hosting commit with the core pin it wants before it asks for the deploy.

## Design

### Files (all under `e2e/`; no product code, no unit tests outside `e2e/`)

| File | Change |
|---|---|
| `e2e/tests/ci-gate-two-repos.spec.ts` | New spec (serial), described below. |
| `e2e/support/ci-script-host.ts` | New: the scripted runner host entry (runs under `tsx`). |
| `e2e/support/ci-script.ts` | New: pure helpers shared by the spec and the host: the answer file format, `ciRunResult(payload, answer)`, read/write of the answer and received files. |
| `e2e/support/ci-script.test.ts` | Optional, recommended: `node:test` unit test of `ciRunResult` (runs in `pnpm -C e2e test:unit`, schema-checked with `CiRunResultSchema`). |
| `e2e/support/runner.ts` | Add an exported `startScriptedCiRunner(home, extraEnv)` that spawns `node <tsx cli> e2e/support/ci-script-host.ts` with the same `runnerEnv(home, …)` and records the pid through the existing `recordPid`, so global teardown (`killAllRunners`) stops it. Existing exports unchanged. |
| `e2e/support/env.ts` | Add a user constant `CIGATE` (`cigate@e2e.test`, own password), like `CIIMPORTER`. |
| `e2e/playwright.config.ts` | Add project `{ name: 'ci-gate-two-repos', testMatch: 'ci-gate-two-repos.spec.ts' }` (no dependency, like `ci-import`; it creates its own user). Not a Docker project. |

### The scripted runner host (`e2e/support/ci-script-host.ts`)

Model it on `e2e/combined/support/scripted-runner-host.ts`, much smaller:

```ts
// env: AOM_RUNNER_HOME, AOM_RUNNER_MOCK=1 (required), AOM_E2E_CI_SCRIPT=<dir with answers.json / received.jsonl>
const paths = runnerPaths(process.env.AOM_RUNNER_HOME!);
const log = createLogger(paths.runnerLog, true);
const file = defaultAuthority();                      // the real policy store
const authority: LocalAuthority = {
  policy: () => file.policy(),
  devopsGranted: (o, a) => file.devopsGranted(o, a),
  takeOwnerTurn: () => false,
  autoApprove: (kind) => kind.startsWith('deploy.'),   // the recipe was approved by the Owner on the site
};
const host = new RunnerHost({ root: paths.root, log, mock: true, runnerOptions: { authority } });
await host.start();
const patched = new WeakSet<object>();
const patch = () => {
  for (const r of host.running.values()) {
    if (patched.has(r.runner)) continue;
    patched.add(r.runner);
    r.runner.ciExec.run = (p) => scriptedCiRun(dir, p);  // see below
  }
};
patch();
setInterval(patch, 200).unref();   // a runner restarted by the host's reload gets patched too
process.stdout.write(`${JSON.stringify({ pid: process.pid })}\n`);
// SIGTERM/SIGINT: host.stop() then exit, like the combined host
```

`scriptedCiRun(dir, payload)`:

1. Append one JSON line to `received.jsonl` at once: `{ repo: payload.repo.name, commit: payload.commit, runId, sha256, at }`.
2. Poll `answers.json` every 100 ms (at most 120 s) for the key `${payload.repo.name}@${payload.commit}`. The spec writes
   the answers of a step before it pushes and asks for the deploy, so normally the first read hits. No answer in time:
   return `outcome: 'error'`, `error: 'no scripted answer for <key>'` (makes a broken spec obvious, never hangs).
3. Return `ciRunResult(payload, answer)`: `{ runId, outcome, error: null, commit, sha256, jobs, durationMs }` where
   `outcome` comes from `ciRunOutcome(jobs)` and every job is a full `CiJobResult` (`name`, `status`, `durationMs`,
   `summary` such as `step 1 "Vitest" failed (exit 1)` or `passed`, `failingStep {index, name, command}` or null,
   `steps`, `logTail`, `logPath: null`, `services: []`, `secrets: []`).

Answer file format (`e2e/support/ci-script.ts`):

```ts
export interface ScriptedJob { name: string; status: 'passed' | 'failed'; failingStep?: { index: number; name: string; command: string }; logTail?: string[] }
export type CiAnswers = Record<string /* `${repo}@${commit}` */, { jobs: ScriptedJob[] }>;
export function setCiAnswers(dir: string, add: CiAnswers): void   // merge + atomic write (tmp file + rename)
export function receivedCiRuns(dir: string): Array<{ repo: string; commit: string; runId: string }>
```

Imports of the host come from the runner sources (`../../apps/runner/src/host.ts`, `log.ts`, `paths.ts`,
`policy/authority.ts`) and from `@aom/shared` through the runner's own resolution, exactly as the combined host does. Start
it with the root `tsx` CLI (`createRequire(join(ROOT,'package.json')).resolve('tsx/package.json')` -> `dist/cli.mjs`, as in
`e2e/combined/support/host.ts` `tsxCli`). The host is paired with the normal `pairRunner(BASE_URL, code, 'CI Gate Box',
HOME)` and gets its repository root with `addRepoRoot(ROOT, HOME)` first (both use the built runner CLI, unchanged).

Note on `ciExec`: it is declared `readonly ciExec: CiExecutor` (`runner.ts` l.620); `readonly` covers the property, not
the method, so assigning `r.runner.ciExec.run` type-checks. Patch right after `host.start()`; no `ci.run` can be pending
for a brand-new workstation, and the 200 ms loop covers a re-created Runner.

### Fixture (all in `test.beforeAll` or a first "setup" test; everything under `join(E2E_DIR, 'ci-gate')`)

1. **Origins and clones.** Bare origins `origin/hosting.git` and `origin/core.git` (branch `main`). The runner's clones
   live in `repos/hosting` and `repos/core` (cloned once, only the runner uses them afterwards). The spec commits in its
   own working clones `work/hosting` and `work/core` and pushes, so it never touches the runner's clones. Git calls with a
   fixed identity and `GIT_CONFIG_GLOBAL=/dev/null`, like `phases.spec.ts`.
2. **The submodule.** Core commits are ordinary commits (a `README.md` line per version). A hosting commit sets the pin
   without checking core out:
   ```sh
   printf '[submodule "core"]\n\tpath = core\n\turl = %s\n' "<abs path of origin/core.git>" > .gitmodules
   git update-index --add --cacheinfo 160000,<coreSha>,core
   git add .gitmodules && git commit -m "Pin core <short>" && git push origin main
   ```
   Push the core commit before the hosting commit that pins it. `readPins` reads the gitlink and `.gitmodules` from the
   commit, and the deploy checkout fills `core/` from the runner's local core clone (`fillDeploySubmodules`), fetching the
   pinned commit from origin. The absolute path normalizes to the same value as the project repository's
   `remote_url_normalized` (`normalizeRemoteUrl`, lowercase on both sides).
3. **User, workstation, project.** `inviteAndAccept(admin, CIGATE)`, `apiAs`, pairing code, `pairRunner`,
   `addRepoRoot(ROOT, HOME)`, `startScriptedCiRunner(HOME, { AOM_MOCK_STEP_MS: '100', AOM_E2E_CI_SCRIPT: SCRIPT })`. Wait
   for `connected` and for the capabilities `ci-run:1` and `deploy-commit-probe:2` (the submodule pins) in
   `workstation_capabilities` (as `ci-import.spec.ts` waits for `ci-import:1`). Project key `CIG`; repositories `hosting`
   and `core` on `main` via `POST /api/projects/:id/repos`; wait for the vault row and both `workstation_repos` rows.
4. **Approved CI checks, both repositories.** `PUT /api/projects/:id/ci-checks/:repoId` with `{ definition, baseSha256:
   null }` (202), wait until `!pendingWrite && observedSha256`, then `POST .../approve { sha256 }` (200), as in
   `ci-import.spec.ts`. Definitions:
   - `core`: jobs `Lint` (step `Biome`: `pnpm lint`) and `Unit tests` (step `Vitest`: `pnpm test`);
   - `hosting`: job `Build` (step `Compile`: `pnpm build`).
   (`services: []`, `secrets: []` on each job.) These commands never run: only their names matter.
5. **Recipe (hand-written, no Docker, no guided setup so no dry run is needed).** Find the vault's delivery folder on
   disk: after step 4 the runner has written `delivery/ci/core.yml` into the local vault, so locate it under
   `workstation_vaults.local_path` (the parent of `ci/`). Write there:
   - `recipe.yaml`:
     ```yaml
     version: 1
     environments:
       - name: uat
         target: cig-local
         repo: hosting
         script: scripts/deploy.sh
         trigger: on_request
         timeoutSec: 120
         releasedBy: auto
         gate:
           requires:
             - { checksPassed: ci, sameCommit: true }
       - name: preview
         target: cig-local
         repo: hosting
         script: scripts/deploy.sh
         trigger: on_request
         timeoutSec: 120
         releasedBy: auto
         gate: none
     ```
   - `scripts/deploy.sh` (mode 755), writing a ledger line the spec reads:
     ```sh
     #!/bin/sh
     set -e
     core=$(git -C "$AOM_DEPLOY_CHECKOUT/core" rev-parse HEAD 2>/dev/null || echo none)
     echo "$AOM_DEPLOY_ENV $AOM_DEPLOY_COMMIT $core" >> "<abs E2E_DIR>/ci-gate/deployed.log"
     ```
   Then `POST /api/projects/:id/deploy-targets { name: 'cig-local', kind: 'local_docker', appUrl: 'http://127.0.0.1:9' }`
   (as `phases.spec.ts`), `POST /api/projects/:id/delivery/inspect`, wait for `delivery_recipes.present` and an
   `observed_hash` with no lint errors, `POST /api/projects/:id/delivery/approve { hash }`, and
   `PUT /api/projects/:id/delivery/mode { mode: 'recipe' }`. Both environments are `on_request`, so nothing deploys by
   itself after a push: every deploy in the spec is one the spec asked for, which keeps the run deterministic.
6. **Initial version.** Push core `C0` and hosting `X0` (pins `C0`) so the branches exist. Do not deploy them.

"A merge" in the spec = push a new core commit and the hosting commit that pins it, then ask for the UAT deploy of the
working-branch tip: `POST /api/projects/:id/delivery/deploy { env: 'uat' }` (no commit). That is the request a merge
trigger makes (the real `after_merge` trigger waits `MERGE_DEBOUNCE_MS` = 2 minutes and needs a finalized card; an
`on_request` environment avoids both). Each step writes its `ci.run` answers (`setCiAnswers`) before it pushes.

Helpers the spec needs (inline in the spec or in `ci-script.ts`):

```ts
const run = (id: string) => q('SELECT id, status, commit, ci_state, ci FROM deploy_runs WHERE id=$1', [id]);
const deployExecs = (runId: string) => q(`SELECT id, payload FROM runner_commands WHERE type='deploy.exec' AND payload->>'runId'=$1`, [runId]);
const ciItems = () => q(`SELECT id, status, title, data FROM desk_items WHERE subject_key=$1 ORDER BY created_at`, [`ci_blocked:${projectId}:uat`]);
const resolvedNote = (id: string) => q(`SELECT payload->>'note' AS note FROM events WHERE type='DeskItemResolved' AND payload->>'deskItemId'=$1`, [id]);
const ciRunRows = () => q('SELECT repo_id, commit, status, trigger FROM ci_runs WHERE project_id=$1', [projectId]);
const deployed = () => existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').trim().split('\n').filter(Boolean) : [];
```

Wait with `waitFor` from `e2e/support/db.ts` (polls every 200 ms) or `expect(...).toPass` / `expect.poll`, and with
Playwright's auto-waiting `expect(locator)` in the browser. No fixed sleeps.

### Scenarios (one serial `test.describe`, `test.describe.configure({ mode: 'serial' })`)

Commits: `C1/X1` (core fails in `Lint`), `C2/X2` (core fails in `Unit tests`), `C3/X3` (fix), `X4` (preview only). `s(c)` =
`c.slice(0, 7)`.

| # | Steps | Hard assertions |
|---|---|---|
| setup | Fixture 1-6 | CI checks of both repositories `approved`; recipe `approved`; `deployed()` empty; `ciRunRows()` empty. |
| 1 | Answers: `hosting@X1` Build passed; `core@C1` Lint failed (failing step `{index:0, name:'Biome', command:'pnpm lint'}`, log tail e.g. `src/app.ts:3:1 lint/style/useConst`, `Found 1 error.`), Unit tests passed. Push C1, X1 (pins C1). `POST deploy {env:'uat'}`. | Response `runs[0].status === 'waiting_ci'` (keep `run1 = runs[0].runId`). Wait until `run1.ci_state === 'failing'` and both `ci_runs` rows are finished (core may fail before hosting answers). Then: `run1.status === 'waiting_ci'`, `run1.commit === X1`; `deployExecs(run1)` has length 0; `deployed()` is empty; `receivedCiRuns()` equals exactly `[core@C1, hosting@X1]` (any order); `ciRunRows()` holds `core/C1 failed` and `hosting/X1 passed`, both trigger `auto`. |
| 2 | Open `/p/CIG/environments` in a browser context from `api.storageState()`. | `page.getByTestId('env-ci-uat').getByText('Blocked: CI failing in core', { exact: true })` is visible (inside `env-card-uat`); `env-ci-repo-uat-core` contains `s(C1)` and `failed`. |
| 3 | Open `/desk`. | DB: `ciItems()` has length 1, status `open`, title contains `is blocked: CI fails in core on ${s(C1)}`; keep its id. UI: `page.getByRole('article', { name: /is blocked: CI fails in core on/ })` has count 1; inside it `desk-ci-repo` contains `core` and `s(C1)`, `desk-ci-job` contains `Lint`, `Failing step: Biome` and `pnpm lint`, the `pre` contains `Found 1 error.`; `desk-ci-link` has `href` ending in `/p/CIG/environments#ci-core`. |
| 4 | Answers: `hosting@X2` passed; `core@C2` Lint passed, Unit tests failed (step `{index:0, name:'Vitest', command:'pnpm test'}`, log tail e.g. `FAIL src/cart.test.ts > totals`, `Tests 1 failed`). Push C2, X2 (pins C2). `POST deploy {env:'uat'}` -> `run2`. | Response `waiting_ci`; `run1.status` becomes `cancelled`; wait until `run2.ci_state === 'failing'`; `deployExecs(run2)` length 0; `deployed()` empty. DB: `ciItems()` still length 1, same id, status `open`, title contains `on ${s(C2)}` and no longer `s(C1)`. UI (reload `/desk`): still one matching article; it shows `s(C2)`, `Unit tests`, `Failing step: Vitest`, `Tests 1 failed`, and no longer `Found 1 error.` or `s(C1)`. `receivedCiRuns()` gained exactly `[core@C2, hosting@X2]`. |
| 5 | Answers: `hosting@X3` passed; `core@C3` both jobs passed. Push C3 (core only changes), X3 (pin bump only). `POST deploy {env:'uat'}` -> `run3`. No further request. | Response `waiting_ci` (held first, so the release that follows is the gate's own). Wait until `run3.status === 'succeeded'`: `run3.commit === X3`; exactly one `deploy.exec` for `run3` whose `payload.commit === X3`; `deployed()` ends with `uat X3 C3`; no other `uat` run was created after `run3` (`SELECT count(*) FROM deploy_runs WHERE env='uat' AND created_at > run3.created_at` = 0); `run2.status === 'cancelled'`. Desk: the item (same id) is no longer `open`, `resolvedNote(id)` is `CI passes again` (literal; `ciPassesAgainNote([])` returns exactly this); UI `/desk` no longer shows the article among open items. CI runs: `receivedCiRuns()` gained exactly `[core@C3, hosting@X3]` (see finding 2), and over the whole run every `${repo}@${commit}` occurs once (no re-run of hosting X1/X2 or core C1/C2). |
| 6 | Push X4 (hosting only, pin unchanged C3). Count `ciRunRows()` and `receivedCiRuns()`. `POST deploy {env:'preview'}` (tip X4). | Response `runs[0].status === 'queued'` (not `waiting_ci`); wait until that run is `succeeded` with commit X4; `deployed()` ends with `preview X4 C3`; `ciRunRows()` count unchanged and no row with `commit = X4`; `GET /api/projects/:id/ci-runs` lists no run on X4; `receivedCiRuns()` unchanged; the preview run row has `ci IS NULL` (no hold snapshot). |
| known failure | Last test, after scenario 6: `test.fail(true, 'Backlog: CI gate Desk title uses the environment name, never its label')`. | The item's title (DB) contains `UAT is blocked: CI fails in core on ${s(C2)}`; the sha is read from the item's `data.repos[0].commit` so the test needs no state from earlier tests. When the product bug is fixed this test passes unexpectedly and Playwright reports it, which is the cue to drop the marker. |

Why the known-failure test is last and separate: in a serial describe, a test that fails as expected does not stop the
chain, but placing it last means even a worker restart cannot skip a real scenario, and scenario 3/4 still assert every
other part of the item hard.

Timeouts: `test.setTimeout(180_000)` for scenarios 1, 4 and 5; `waitFor(..., 90_000)` for CI and deploy states. CI
answers are immediate, the deploy script takes well under a second plus the default `health: none` grace of 3 s.

### Acceptance criteria -> design

| Criterion | Where |
|---|---|
| New spec in `e2e/tests/`, helpers under `e2e/` only | Files table; nothing outside `e2e/`. |
| S1: `waiting_ci`, no UAT deploy started | Scenario 1: response and row status, `ci_state failing`, no `deploy.exec`, empty deploy ledger. |
| S2: card shows "Blocked: CI failing in core" | Scenario 2, exact text in `env-ci-uat`. |
| S3: exactly one item "UAT is blocked: CI fails in core on <sha>" with job, step, log line, #ci-core link | Scenario 3 (one item, sha, job, step, log line, `#ci-core` link, hard) plus the known-failure test for the "UAT" wording (product shows "uat"; backlog suggestion filed). |
| S4: still one item, now second sha, job, step, log lines | Scenario 4 (same id, new sha/job/step/log, old ones gone). |
| S5: ci.run for core and none for hosting; UAT deploys the fixing commit by itself; item closed "CI passes again" | Scenario 5. Hosting assertion per finding 2 (exact new runs core@C3 + hosting@X3, never a second run of any repository+commit); owner question pending, follow its answer if it differs. Held-then-released same run id and commit, one `deploy.exec`, ledger line, closed item with note `CI passes again`. |
| S6: deploy without CI succeeds, no `ci_runs` row | Scenario 6 (DB count, no X4 row, API listing, no `ci.run` received). |
| Passes in a tester shift on 1.10.3 with the GWP-69 Chromium pins | Plain Playwright project, Chromium only through the existing config; no browser or Playwright change. Run: `aom-env --timeout 20 -- pnpm -C e2e regression -- --project=ci-gate-two-repos`. |
| Fails when the gate is broken (checked once by hand) | Throwaway change, for example in `apps/server/src/delivery/runs.ts` make `ciWait` always `null` (so a CI-gated deploy is refused or goes ahead), or in `ci-gate.ts` skip `afterCiHold`. Rebuild the server (`pnpm build`, the suite runs the built server), run the spec, record which assertion of scenario 1 or 2 failed, revert. Not committed. |
| Deterministic, no network, no remote, no tokens | Local bare origins, `on_request` environments, scripted CI, mock runtime (`AOM_RUNNER_MOCK=1`), fresh DB and `E2E_DIR` per suite run (`global-setup.ts`), polling only. |

### Risks and traps

- **The host mirrors part of `cli.ts start()`.** Keep it minimal (no approvals page, no self-updater, no startup check:
  mock mode skips those anyway) and comment which product file it follows. If `RunnerHost` options change, this host fails
  to start loudly rather than silently.
- **`autoApprove` scope.** Only `deploy.*` kinds. Do not auto-approve anything else; `ci.write`, `vault.configure` and
  `recipe.inspect` already run under the default policy (they do in `ci-import.spec.ts`).
- **Policy dir.** The host uses the default policy dir like every other e2e runner. Do not write a `policy.json`.
- **Runner clones vs working clones.** Never commit in `repos/*` (the runner fetches and makes deploy worktrees there).
- **Submodule URL.** Must be the same absolute path string used as the core repository's `remoteUrl`, or the pin is
  stored with `repoId: null` and core is silently "not in the version" (the spec would then fail in scenario 1 with
  `received` lacking core, which is the right failure, but it wastes a run).
- **Ordering of answers.** Write the answers before pushing; the host waits for a missing answer, but a typo in a key
  produces an `error` outcome ("CI could not run") rather than `failed`, and scenario 1 then fails on the job/step text.
- **Exact texts.** Keep `Blocked: CI failing in core` (exact), `CI passes again` (exact) and
  `UAT is blocked: CI fails in core on <sha7>` (known failure). Do not loosen them; a wording difference is a bug report.
- **Open card overlap.** GWP-92 (N3b) changes deadlines, settle and newest-run-per-commit logic in `ci-runs.ts`,
  `ci-manual.ts` and `reconcileCiHolds`. Nothing here depends on deadlines (answers are immediate). If GWP-92 merges first
  and scenario 5 changes behaviour, that is a product finding, not a reason to edit the spec.
- **Shared helpers.** `support/runner.ts` and `support/env.ts` get additions only. Run `ci-import` afterwards
  (`--project=ci-import`) and `pnpm -C e2e test:unit` to show existing callers still work.

### Test plan for the tester (build and test stage)

1. Run only the new project three times in a row:
   `aom-env --timeout 20 -- pnpm -C e2e regression -- --project=ci-gate-two-repos` (x3). Expected: all pass, with the
   final wording test reported as expected failure.
2. Break the gate once by hand (see the criteria table), rebuild, run, record the failing assertion (scenario 1 or 2) on
   the card, revert. Do not commit it.
3. Run `--project=ci-import` and `pnpm -C e2e test:unit` to confirm the shared helpers.
4. Attach the Playwright result (and the trace of any failure). If a scenario fails because of product behaviour, file a
   GWP bug with the scenario number, expected, actual and the trace.
