# GWP-935: the test copy starts before its tools are there (project setup)

Base: `release/guildwise2.0` at `e592b3b62`. Repository: GuildwiseHQ only. Related: GWP-933 (same setup pages and
`packages/shared/src/bootstrap/words.ts`, same group). If it merges first, keep its wording and add only the new texts
listed in section 4.

## 1. The question

On UAT (Mac, Astro starter) "Start a test copy" failed at once with "The test copy did not start.", and Try again failed
the same way. The DB showed four separate faults:

1. The test copy started 20 ms after `env.ensure` was sent, so its `npm install` ran with no Guildwise Node.js (exit 127).
2. The environment check ended `needs_access` with an open tool question, but the step failed instead of waiting.
3. Try again sent only `run.start`, and the page never said why the copy failed.
4. "Install the tools" reported done (1 of 1) without installing Node.js. Afterwards the project pinned 22.23.4. The
   trusted list says 22.23.5, so the Desk question read "node", "Not on the trusted list, 1 MB".

Also: 5. the still-empty repository raised "Working branch not found" (a hygiene finding, then a DevOps request).

## 2. Findings (code read on the base commit)

### 2.1 The race (R1)

`apps/server/src/bootstrap/engine.ts` `applyBootstrapStepResult`: when the `commit` step ends (or `repository` when
commit does not apply), it appends `environmentRequestEvents(..., 'bootstrap')`, which queues `env.ensure`. Then in the
same call chain it runs `advanceBootstrap`, whose `advanceOnce` reaches `testcopy` and calls `startRunIn` at once. That
queues `run.start` right after `env.ensure`. Nothing waits for the `EnvironmentPrepared` answer. The runner runs both
(the env check and the run are separate commands), and the run's `install` setup step (`npm install`, from
`packages/shared/src/bootstrap/run-plan.ts`) found no npm.

### 2.2 No waiting state for the test copy (R2)

- The `testcopy` step (`STEP_WHERE = 'run'`) only knows "run started" (`env_id`) and the pass maps
  `run_environments.state` `failed|stopped` to `start_failed` (`apps/server/src/bootstrap/pass.ts` `settle`). There
  is no phase "waiting for the environment" and no link to a Desk item.
- The tools step already has a waiting state (`BootstrapStepNeedsYou`, `bootstrap_steps.waiting_on_desk`, the backstop
  in `pass.ts` and `tool-holds.ts`). We reuse that pattern.
- After a yes, `apps/server/src/commands/tool-items.ts` `toolItemEffectsIn` already queues a new environment check
  (`environmentRequestEvents(..., 'tool_approved')`). A no queues nothing.
- The Desk item for a tool (`apps/server/src/commands/tools.ts` `applyToolRequest`) stores `data.workstationId`,
  `requestId`, `toolId`, `toolLabel`, `toolVersion`, `toolSizeBytes`. The web app opens one item at `/desk/:id`
  (`apps/web/src/router.tsx`).

### 2.3 Try again and the failure reason (R3)

- `retryStep` only moves the step back to `waiting`. For `testcopy`, `advanceOnce` then calls `startRunIn` again: it
  sends only `run.start`.
- The real reason already exists. For a test plan (`replayed && !plan_id`), `applyRunReplayFailed`
  (`apps/server/src/commands/runs.ts` ~1085) writes `run_environments.last_error` as
  `step "install" failed (exit 127)\n\nLast output:\n<tail>`. The Run panel already shows it (`RunPanel.tsx`
  `env.lastError`). The setup DTO never reads it.

### 2.4 Why "Install the tools" was done without Node.js, and where 22.23.4 came from (R4)

- The tools step (`apps/runner/src/runner.ts` ~2019, `ensureTools`) calls `ensureEnv` with
  `{ toolsOnly, onlyTools: ids, extraTools: ids }`. At this point the repository is still empty, so `node` is added as an
  "extra" tool with `params: {}` (`apps/runner/src/toolchain/ensure.ts` ~702).
- With no `params.nodeVersion`, `ownNode()` is false (`apps/runner/src/toolchain/stacks.ts` ~561). The `node` check
  then probes `node` on PATH. The system Node.js 22.24.0 passes, so the tool reports `ok` and the step reports
  `toolsDone 1/1`. The version the starter declares (`{ id, version }` in the step payload) is never used.
- After the starter is created, the project's files pin Node (`nodePin` takes the highest of `.nvmrc`, `.node-version`,
  `.tool-versions` and the lower bound of `engines.node`). None of our code writes a Node pin: grep finds 22.23.4 only in
  `scripts/node-runtime.json`, the runner's own bundled Node, and in test fixtures. So the 22.23.4 pin came from the files
  `npm create astro@5.3.3 --template minimal` produced, most likely the template's `engines.node` lower bound. We cannot
  control that value, so the design stops relying on it (it writes an explicit `.nvmrc`, see 3.4).
- The strict rule (card 21) then ignores the system Node. The tool manager is asked for `node@22.23.4`.
  `trustedEntryFor('node', '22.23.4')` does not match the 22.23.5 entry, so the tool is off the list.
  `ToolManager.one` calls `ask(need, ctx, need.id, version, 0, ...)` (`apps/runner/src/toolbox/manager.ts` ~151), which
  is where the label "node" and size 0 come from. The server renders size 0 as `Math.max(1, ...)` = "1 MB"
  (`apps/server/src/commands/tools.ts` `sizeWords`).
- `nodeUserInstall` (`apps/runner/src/toolchain/sources.ts`) installs "the newest release of the pinned major that meets
  the pin", not the exact version. So even with a pin of 22.23.5 it could install 22.24.x.
- Versions today:

| tool | starters (`catalogue.ts`) | trusted list (`trusted-list.ts`) | `docs/TRUSTED-TOOLS.md` | runner pins |
|---|---|---|---|---|
| node | 22.23.5 | 22.23.5 | 22.23.5 | **22.23.4** (`scripts/node-runtime.json`, the runner's bundled Node, 4 platforms with sha256) |
| python-uv | 0.13.9 | 0.13.9 | 0.13.9 | 0.13.9 (`pins.ts` `UV_VERSION`) |
| python, ruby, bundler, php, composer, dotnet-sdk, go | same in both | same | same | none |

### 2.5 "Working branch not found" (R5)

The runner's hygiene marks `branch_missing` when the working branch exists neither locally nor on origin
(`apps/runner/src/devops/hygiene.ts` ~572). That is true for the new repository until the commit step pushes. The server
stores it as a finding in `hygieneReportEvents` (`apps/server/src/commands/hygiene.ts` ~676) and the projection
`HygieneRepoReported`. The CEO detector `detectHygiene` turns it into a signal, which is why Ada opened a DevOps
request. The server already has the right test for "commit step not finished": `bootstrapHoldsEnvironment`
(`apps/server/src/commands/workstation-setup.ts` ~338), which is used to hold back `env.ensure`.

## 3. Options and decisions

### 3.1 How the test copy waits (R1, R2)

- A. Poll `project_environments` from the pass until it is `ready`. This is slow (the pass interval), it races with an
  older `ready` row, and it cannot tell which check the row belongs to.
- B. **Chosen.** The `testcopy` step gets its own "environment check" phase, keyed by the `env.ensure` request id. The
  step records the check it waits for. The check's answer (`applyEnvEnsureResult`) advances the step at once: ready
  starts the run, needs_access waits on the Desk item, failed fails. Every newer check for the same project and computer
  (after a yes) re-points the step to the newer request id. This is the same "latest request wins" rule that
  `project_environments.request_id` already follows.

### 3.2 One Node.js version (R4)

- A. Align everything to 22.23.4. This needs no new checksums (the trusted entry is `pending`, with no files). But it
  moves the catalogue, the trusted list and the docs back to an older patch, and the agents' own environment already
  uses 22.23.5.
- B. **Chosen: 22.23.5 everywhere.** The catalogue, the trusted list and the docs already say 22.23.5. Only
  `scripts/node-runtime.json` moves: four URLs plus four sha256 values for linux-x64, linux-arm64, darwin-x64 and
  darwin-arm64, each read with `aom fetch-pinned --url <file> --checksums https://nodejs.org/dist/v22.23.5/SHASUMS256.txt`.
  Never type a hash by hand. If fetch-pinned refuses (unknown key), raise a Desk question naming the fingerprint. Do not
  leave the files out of step.
- A single source of truth in code is not possible today: the trusted list is runner data that changes only through a
  card (its header says so), and `node-runtime.json` is read by shell release scripts. So the guard is the comparison
  test (section 5). The starters keep the one `NODE` constant.

### 3.3 Where the starter's Node pin comes from (R4)

- A. Treat an `engines` lower bound (`>=22.23.4`) as satisfied by the trusted 22.23.5. This changes trusted-list
  matching for every repository, which is a policy change and out of scope.
- B. **Chosen.** Every Node starter writes an exact `.nvmrc` with `NODE.version` (a `write` create step after the create
  command). `nodePin` takes the highest pin, so the project pins 22.23.5 whatever the template's `engines` says. The
  env check after the first version then matches the trusted entry and finds the Node.js the tools step installed. The
  `.nvmrc` is also committed in the first version, as a real project would have it.

## 4. Design

### 4.1 Shared (`packages/shared`)

- `bootstrap/errors.ts`: add the codes `env_tool_declined` (the test copy's tool was declined) and `env_not_ready` (the
  environment check ended failed, or needs access with no Desk item to answer).
- `events/bootstrap.ts`:
  - `BootstrapStepStarted` gets `envCheckId: Id.optional()`.
  - `BootstrapStepNeedsYou` gets `deskItemId: Id.optional()`, `toolId: z.string().max(60).optional()` and
    `toolVersion: z.string().max(40).optional()`.
  - New event `BootstrapStepEnvCheck { jobId, step, attempt, requestId }`: a newer check replaces the one the step
    waits for.
- `bootstrap/api.ts` DTO (all fields optional, so older clients still parse):
  - `needsYou` desk variant: `deskItemId?: uuid`, `text?: string` (the full sentence).
  - `error`: `output?: { reason: string; lines: string[] }` and `deskItemId?: uuid`.
- `bootstrap/words.ts`. New texts; take GWP-933's words for everything else:
  - `waitingForYes: (tool, version, computer) => \`Waiting for your yes: install ${tool} ${version} on ${computer}\``
  - `answerOnDesk: 'Answer on the Desk'` (the button to the exact item)
  - `checkingTools: (computer) => \`Checking the tools on ${computer} first. The test copy starts when they are ready.\``
  - `failureText('env_tool_declined')`: title `You said no to installing ${tool}${version ? ` ${version}` : ''} on ${computer}.`,
    body `The test copy needs it. Try again to be asked again, or skip and start the test copy later.` The tool name
    comes from `spec.tools` label by `facts.toolId` (the "Node.js" label); add `toolVersion` to `BootstrapFactsSchema`
    (`z.string().max(40).optional()`).
  - `failureText('env_not_ready')`: title `The tools on ${computer} are not ready.`, body
    `The environment check did not pass. See Computers, Development environment, then try again.`
  - `start_failed` keeps its title. When output is present the UI shows the reason and lines under it (4.4).
- `stacks/catalogue.ts`: every starter whose `tools` include `NODE` (nextjs, astro, vite-react, sveltekit, expo) gets a
  last create step `{ kind: 'write', path: '.nvmrc', text: \`${NODE.version}\n\` }`. Check the subtitle (`commandText`
  now ends with `write .nvmrc`) and any catalogue tests that list steps.

### 4.2 Server (`apps/server`)

Migration `apps/server/migrations/3087_bootstrap_testcopy_env.sql` (take the next free number at build time):

```sql
ALTER TABLE bootstrap_steps ADD COLUMN IF NOT EXISTS env_check_id uuid;
ALTER TABLE bootstrap_steps ADD COLUMN IF NOT EXISTS waiting_for jsonb;
```

Projection `projections/bootstrap.ts`:

- `Started`: with `envCheckId` set `env_check_id` to it; with `envId` (the run started) keep `env_check_id` as it is.
- `NeedsYou`: also `waiting_for = {deskItemId, toolId, toolVersion}`.
- `EnvCheck`: `env_check_id = requestId`, `waiting_on_desk = NULL`, `waiting_for = NULL`.
- `Done`, `Failed`, `Retried`: `waiting_for = NULL`. `Retried` also sets `env_check_id = NULL`.

`loadSteps` returns `envCheckId` and `waitingFor`.

`bootstrap/engine.ts`:

1. Extract the current test-copy block of `advanceOnce` (startRunIn, adopt `already_running`, `ensureCopyAddressIn`,
   `BootstrapStepStarted {envId}`, deliver) into `startTestCopyIn(ctx, tx, job, step, repo, plan)`. Keep the behaviour
   the same.
2. `advanceOnce`, testcopy with `state === 'waiting'`: after the repo and plan checks, call
   `environmentRequestEvents(ctx, tx, projectId, wsId, 'bootstrap_testcopy')`.
   - If it returns events: append them plus `BootstrapStepStarted { step: 'testcopy', attempt, envCheckId: <its requestId> }`,
     deliver to the computer, and return. No `run.start`.
   - If it returns nothing (no workstation key: an older runner, which must never be held back; the project is not
     active), call `startTestCopyIn` as today.
3. New reason `'bootstrap_testcopy'` in `environmentRequestEvents`. It bypasses the "already preparing" guard the way
   `manual` and `tool_approved` do, so every attempt (first try and Try again) has its own check and its own request id.
4. `applyBootstrapStepResult`, the `ready` block after `commit` (or after `repository` without commit): queue
   `env.ensure` there only when the `testcopy` step is not going to run (it is `skipped` / not applicable). Otherwise
   the testcopy step sends it (2), so there is exactly one check and it is the one the step waits for.
5. `environmentRequestEvents` (every env check goes through it): when a running bootstrap job of this project and
   computer has `testcopy` in `running` with `env_id IS NULL`, add `BootstrapStepEnvCheck { requestId }` to the
   returned events (the caller appends them). After a yes, the `tool_approved` check then becomes the one the step
   waits for. Implement the lookup as a small exported helper in `bootstrap/engine.ts` (or a new
   `bootstrap/env-gate.ts`) to avoid an import loop. `workstation-setup.ts` already imports from the bootstrap side
   indirectly, so check the import graph.
6. New `bootstrapEnvChecked(ctx, tx, projectId, workstationId, requestId, report)` in the same module. Call it from
   `applyEnvEnsureResult` (`commands/workstation-setup.ts`) inside its transaction, after `EnvironmentPrepared`, and call
   `advanceBootstrap`/deliver after commit. It finds the running job for project and computer, with `testcopy` running,
   `env_id IS NULL` and `env_check_id = requestId`. Anything else is ignored (a stale or other check). Then:
   - `report.state === 'ready'`: `startTestCopyIn` at once. This is where `run.start` is queued, only here or in (2)
     for old runners.
   - `needs_access`: the open tool Desk items of the project on this computer
     (`kind='tool' AND status='open' AND data->>'workstationId' = ws`, newest first).
     - If there is one: `BootstrapStepNeedsYou { waitingOnDesk: n, deskItemId, toolId, toolVersion }`. The step stays
       running.
     - If none, but a tool item of this project and computer was closed not-approved since the step started
       (`toolDeskOf(..., started_at).declined`): `BootstrapStepFailed env_tool_declined {toolId, toolVersion}`.
     - Otherwise: `BootstrapStepFailed env_not_ready`.
   - `failed`: `BootstrapStepFailed env_not_ready`.
7. A no on the Desk: in `toolItemEffectsIn` (the shared close path for the Desk, the computer and the hold backstop),
   when `outcome !== 'approved'` and the testcopy step of a running job for `item.project_id` and
   `data.workstationId` is running with `waiting_for.deskItemId = item.id` (or `waiting_on_desk IS NOT NULL`), append
   `BootstrapStepFailed env_tool_declined { toolId, toolVersion }` from the item data. A yes needs nothing new: the
   existing `tool_approved` check plus (5) and (6) start the copy by itself.
8. `retryStep` needs no change for testcopy: the step goes back to `waiting`, (2) sends a fresh forced check, and
   `run.start` only follows a ready answer. Extend `askToolsAgainIn` so that `key === 'testcopy'` with
   `error_code = 'env_tool_declined'` also sends `tool.retry`. Otherwise the runner finds the old decline and the check
   ends `needs_access` "You said no" with no Desk item.

`bootstrap/pass.ts` `settle`, as the backstop for a missed answer or a crash between transactions:

- Testcopy running with `envId` null and `envCheckId` set: read `project_environments` for project and computer.
  - If `request_id = envCheckId` and the state is not `preparing`: run the same `bootstrapEnvChecked` decision
    (idempotent).
  - If `waitingFor` is set and the item is closed: approved with no newer check means queue `tool_approved`; declined
    means fail `env_tool_declined`.
  - If still `preparing` after `PREPARE_STALE_MS` (export it): fail `env_not_ready`, so the wait is never silent.
- The existing `testcopy && envId` branch stays. `start_failed` keeps its code; the reason is read at render time (4.2
  DTO).

`bootstrap/dto.ts`:

- Testcopy running, `env_id` null, no `waiting_for`: `note = checkingTools(computer)`. If the computer is offline:
  `needsYou computer_offline` (add `testcopy` to that check only in this phase).
- Testcopy running with `waiting_for`: `needsYou = { kind: 'desk', count, deskItemId, text: waitingForYes(name, version, computer) }`.
  The name is the `spec.tools` label for `toolId`, else the item's `toolLabel`. The version is `toolVersion`.
  The tools step keeps its current texts (an E2E spec asserts "Waiting for your answer on the Desk (1)" and "Open Desk").
- Testcopy failed `start_failed` with `env_id`: read `run_environments.last_error`. Split at `\n\nLast output:\n` into
  `reason` (first part, at most 300 characters) and `lines` (last 15 non-empty lines, each at most 300 characters). Set
  `error.output`. If an open tool item of this project and computer exists, also set `error.deskItemId`.

`commands/tools.ts` `applyToolRequest`: when `sizeBytes <= 0`, the body has no size: `"... From the trusted list."`
instead of `", 1 MB"`. Keep `sizeWords` for real sizes.

`commands/hygiene.ts` `hygieneReportEvents` (R5): for each reported repository whose `problem.kind === 'branch_missing'`
and whose project's bootstrap commit step is not `done`/`skipped`, send `problem: null` and add the action line
`working branch not there yet: the setup has not saved the first version`. Export and reuse `bootstrapHoldsEnvironment`
(rename to `bootstrapCommitPending` if you like; it has one caller today). After the commit step, `branch_missing` is
recorded exactly as before. The app-identity branch below it is untouched.

### 4.3 Runner (`apps/runner`)

- `toolchain/stacks.ts`: export `pinParams(toolId, version): Params`. For `node` it returns
  `{ nodeVersion: v, nodeMajor: major, nodeExact: '1' }`. For other starter tools, map only where a `TOOLS` spec reads a
  param (python `pythonVersion` as major.minor, dotnet-sdk `sdkMajor`); else `{}`.
- `toolchain/ensure.ts`: `EnsureEnvOpts`/deps gets `extraToolVersions?: Record<string, string>`. The extra-tool loop
  (~702) uses `params: pinParams(toolId, version)` when a version is given. As a result, `ownNode` is true in the tools
  step, the check probes only Guildwise's own Node.js (the system Node no longer counts), `minVersion` is 22.23.5, and
  the tool manager is asked for `node@22.23.5`, which is on the list.
- `runner.ts` `ensureTools`: pass `extraToolVersions: Object.fromEntries(p.tools.map(t => [t.id, t.version]))`.
- `toolchain/sources.ts` `nodeUserInstall`: when `params.nodeExact === '1'`, pick exactly `v${want}` from `index.json`
  (error `no Node.js ${want} in nodejs.org/dist/index.json` if it is missing). Without the flag, keep the current
  "newest of the major" rule for repositories (card 21).
- `toolbox/manager.ts`: `ToolNeed` gets `label?: string`. `ensure.ts` passes `label: spec.name`. The off-list `ask`
  uses `need.label ?? need.id` (gives "Node.js", not "node"). The size stays 0 when unknown; the server no longer
  renders it (4.2).
- `bootstrap/index.ts` `tools()`: no logic change. A tool that is missing now reports `missing`/`needs_access`, so
  done is no longer 1/1.
- `scripts/node-runtime.json`: 22.23.5, all four platforms (3.2). Update `test/runner-release-scripts.test.ts` ~276 to
  expect the version from the file or the catalogue, not the literal.

### 4.4 Web (`apps/web`)

`components/bootstrap/BootstrapStepList.tsx`:

- Desk `needsYou` with `deskItemId`: show `needsYou.text`, then
  `<ButtonLink to={`/desk/${deskItemId}`} variant="secondary" size="sm" data-testid="bootstrap-desk-item-<key>">`
  labelled `BOOTSTRAP_WORDS.answerOnDesk`. Without `deskItemId`, keep today's line (the tools step).
- Inside the failed callout, when `error.output` is set: the reason, then a
  `<pre data-testid="bootstrap-error-output" className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs font-mono">`
  with the lines. When `error.deskItemId` is set, add the same Desk button.
- Use `flex-wrap`, so it fits at 375 px. The `note` already renders the "Checking the tools" line.

### 4.5 Docs

- `docs/TRUSTED-TOOLS.md`: one line saying the comparison test guards the versions.
- `docs/STACK-CATALOGUE.md`: Node starters write `.nvmrc`.
- `docs/RUNNER.md`: the bundled Node version, if it is named there.

## 5. Tests and the acceptance criteria

Server tests use a fake runner that answers `env.ensure` with `needs_access` and then `ready`. Extend the existing
bootstrap engine test file; find it with `grep -rl advanceBootstrap apps/server/test`.

| # | Acceptance criterion | Design | Test |
|---|---|---|---|
| 1 | needs_access: no run.start, step waiting, not failed | 4.2 (2), (6) | server: after commit done, exactly one `env.ensure` and no `run.start` in `runner_commands`; answer needs_access with an open tool item: step `running`, DTO `needsYou.kind='desk'` |
| 2 | text with tool, version, computer; button to the exact item | 4.1 words, 4.2 DTO, 4.4 | server DTO: `text === 'Waiting for your yes: install Node.js 22.23.5 on <ws>'`, `deskItemId` = item id. Web: link href `/desk/<id>` |
| 3 | yes plus ready starts by itself, run.start only after ready | 4.2 (5), (6), `toolItemEffectsIn` | server: approve the item, then a new `env.ensure` with the step's `env_check_id` re-pointed; `run.start` appears only after the ready answer |
| 4 | no fails with clear text | 4.2 (7), words | server: decline the item; step failed `env_tool_declined`, title "You said no to installing Node.js 22.23.5 on ..." |
| 5 | Try again sends the env check first; needs_access waits | 4.2 (2), (3), (8) | server: fail testcopy, retry; a new `env.ensure` and no `run.start`; ready leads to `run.start`; needs_access leads to waiting |
| 6 | failing copy shows the step and the last lines | 4.2 DTO, 4.4 | server: `applyRunReplayFailed` with `step "install" failed (exit 127)` plus a tail; the pass fails `start_failed`; DTO `error.output.reason` / `lines`. Web: `bootstrap-error-output` shows them |
| 7 | version comparison test | 3.2, section 5 | runner: `apps/runner/test/tool-versions-agree.test.ts` (below) |
| 8 | Install the tools installs the pinned version, not done while missing; no later question | 4.3, 3.3 | runner: tools step with system node only reports node `missing`/`needs_access` (not 1/1); `nodeUserInstall` with `nodeExact` picks exactly 22.23.5 when 22.24.0 is newest; an astro starter folder (create steps with a fake executor) detects `nodeVersion === NODE.version` |
| 9 | Desk question: display name, trusted status, no size when unknown | 4.3 manager, 4.2 tools.ts | runner: off-list ask raises `label 'Node.js'`; `node@22.23.5` is on the list. Server: `sizeBytes 0` body has no "MB" |
| 10 | no branch_missing before commit; still after | 4.2 hygiene | server: hygiene report with `branch_missing` while commit is `running` means no open finding and no signal; with commit `done`, the finding is open as before |
| 11 | browser test at 375 and 1280 px | 4.4 | web vitest (`apps/web/src/test/bootstrap-setup.test.tsx`): waiting text, the Desk link href and the output block. The Playwright spec at both widths is the tester's (new spec) |
| 12 | full server and runner suites | — | builder runs both, plus the web and shared tests |

The comparison test (R4) goes in `apps/runner/test/tool-versions-agree.test.ts`:

- For every tool id in `STARTERS[].tools`, all starters give one version.
- `TRUSTED_TOOLS` has that id with that version.
- The `docs/TRUSTED-TOOLS.md` table row has that version.
- `pins.ts` (`UV_VERSION` for `python-uv`) matches where there is a runner pin.
- For `node`, every URL in `scripts/node-runtime.json` contains `v${version}/node-v${version}-` and there are 4
  platforms.
- It also checks that every `TRUSTED_TOOLS` id is a starter tool.
- It fails with a list of the mismatches.

Existing tests to review: `apps/runner/test/runner-release-scripts.test.ts`, the catalogue and starter tests (the new
`write .nvmrc` step and subtitle), the bootstrap engine and pass tests (`env.ensure` is no longer queued at commit when
testcopy runs; testcopy no longer starts at once), `toolchain-ensure.test.ts` (extra tools with a version),
`toolbox` manager tests (label), and the tools.ts Desk body test. Fixtures that use 22.23.4
(`user-install.test.ts`, `installer-office.test.ts`, `toolchain-ensure.test.ts`) are fixture data, not pins. Leave
them.

## 6. Risks

- **Import loop**: `workstation-setup.ts` and `bootstrap/engine.ts` already import each other's area (engine imports
  `environmentRequestEvents`). Put the new helpers in `bootstrap/env-gate.ts`, which imports only `db` and `shared`.
- **Old runners**: no `workstation_keys` row means no env check, and the test copy starts as today (2).
- **Projection rebuild**: the new columns come only from bootstrap events, so a rebuild is deterministic.
- **Behaviour kept**: test copies outside setup (`startRun`, "Test these steps") and the tools-step texts and flow are
  untouched. A repository's Node pin keeps "newest of the major" unless `nodeExact` is set (tools step only).
  `branch_missing` after commit is unchanged.
- **Tool approval is not weakened**: no new install path. The tools step asks the same tool manager, now with the
  right version. A Strict computer still asks, and the system Node.js is still not used.
- **Checksums**: `node-runtime.json` must get real sha256 values from `aom fetch-pinned` for all four platforms, or the
  card stops with a question.
- **GWP-933** rewords `words.ts`, `SettingUp` and `BootstrapStepList`. Merge its wording and add only 4.1's new texts.
- **E2E**: `e2e/tests/bootstrap.spec.ts` asserts the tools-step texts only. They are kept, so no spec change is needed.
  A spec that expects `env.ensure` right after commit would need a look by the tester.
- **Size**: large (server engine, projection and migration, runner ensure/manager/sources, shared words/events/catalogue,
  web). The risk tier is already large.
