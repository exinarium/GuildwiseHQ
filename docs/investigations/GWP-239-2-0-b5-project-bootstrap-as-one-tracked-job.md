# GWP-239 (2.0 B5): Project bootstrap as one tracked job: design

Status: design, reviewed on 2026-12-17 against the landed A1, A9, A10, B1, B2, B3 and B4 (base `development` at
d3a003b8a). Section 12 lists what the review changed; the changed places are marked **(rev)**.
Design inputs: `docs/design/v2/` (A1): GW2-01-SPEC s3 (rules), s4 (words) and s5.6 (B1r to B5r); GW2-02-SCREENS np-02,
np-06, np-07, np-08, w-01, w-02; GW2-03-DESIGN-NOTES point 8; GW2-04-BUILD-CARDS B5 and B7; and the prototype source
(`GW2-prototype-source.zip`, `src/project.js` `RUNSTEPS`, `npRun`, `npRetry`, `npSkip`).

## 1. The question

How does "Start the project" become one job with eight recorded steps? Each step needs a state, its last error and
timestamps on the server. The job has to survive a runner kill and resume at the interrupted step without duplicating
anything. Failed steps need "Try again", and safe steps need "Skip". The job is shown live on the setup page (np-06,
np-07, np-08) and on Home. Projects made this way must never get the empty-repository Desk item. All of this has to hold
to the rules: the runner does the machine work, the server never calls a model, and no git, AI or database sign-in
reaches the server.

## 2. Findings

### 2.1 What the design set draws

np-06 "Setting up {project}", lead text "Each line is something you used to do by hand. Leave this page if you like;
Home shows the progress." The eight lines, with their subtitles (GW2-02-SCREENS np-06 and prototype `RUNSTEPS`):

| # | Key | Title (screen words) | Subtitle |
| --- | --- | --- | --- |
| 1 | `project` | Create the project | `{name}, key {KEY}` |
| 2 | `repository` | Create the repository on GitHub · local: Create the code folder on {computer} | `{owner}/{repo}, private` · local: `~/guildwise/{slug}` |
| 3 | `tools` | Install the tools | tool labels joined by ` · ` |
| 4 | `starter` | Create the starter app | the starter's create command (monospace) |
| 5 | `commit` | Save the first version | `First commit by {Commit as name}, built with Guildwise` |
| 6 | `testcopy` | Start a test copy | `Runs on {computer}, only you can open it` |
| 7 | `crew` | Hire the team | the crew's names joined by `, ` |
| 8 | `handover` | Hand over to {BA name} | drawn: "She writes the first four cards" (see 4.8) |

Row states in the prototype: `ok` (check icon), `run` (bold title, no icon), `bad` (x icon plus the danger callout and
three buttons), `wait` (subtle text). There is a progress bar above the rows at `done / 8`.
np-07 (failed, tools step): bold "The browser for tests did not download." then "The connection dropped at 61%. Nothing
is broken; the other tools are installed." Buttons: **Try again** (primary, refresh icon), **Skip, install it later**,
**Ask Atlas to look** (ghost; the toast says "Atlas is looking. You will get a Desk note.").
np-08 (ready) is the end page: "{project} is running", the starter preview at the test address (the address itself is
B7's), "{BA} is writing {KEY}-1", "Atlas is watching the test copy", "{n} things already need you" with Open Desk, the
"What was set up" box (Code, Built with, Team, Tools) and "Open the project".
Home: the drawn Home (w-01, w-02) is D2's page. Today `/` only redirects to the last project's board
(`apps/web/src/router.tsx` `Home`). The only drawn progress pattern on Home is the "Finish setting up · 3 of 4 steps
done · Continue" card (w-01, prototype `work.js` `setupCard`).
Spec: B2r says "waiting, running, done or failed". The card adds `skipped`. B3r: "survives closing the page and
restarting the runner". B5r: never the "empty repository" Desk item.

### 2.2 What the code has today

- **Project creation**: `apps/server/src/commands/projects.ts` `createProject` makes `randomUUID()` and, in one
  `withAppendTx`, runs the limit and workflow checks and the key-taken check. It then appends `ProjectCreated`
  (+ `ProjectCommitAsSet`) and calls `ensureProjectVaultIn` and `ensureBusinessWorkflows`, and since A10, when
  `input.code` is set, `addLocalRepoIn`. It takes no project id from the caller.
- **The plan (B4, landed)** **(rev)**: `packages/shared/src/projects/plan.ts` `ProjectPlanSchema`: `name`, `key`,
  `builtWith { pick, alternatives, chosen }` (`chosen` is a B1 starter id **or** a no-code option such as
  `no-code-research`), `repository` = `{kind:'new', owner: string|null, name}` | `{kind:'existing', remote, name}` |
  `{kind:'local', name}` | `{kind:'none'}` (no visibility field), `crew { preset, reason }`, `tools: {id, install}[]`
  (runner tool ids, in the starter's order), `runsOn { workstationId }`, `firstCards: {title, description}[]` (1 to 8).
  `plan-catalogue.ts` `builtWithOption(id)` gives `noCode`, `tools` and `workflowKey`. The draft table is
  `project_plan_drafts` (migration 3049, an **operational** table, one open draft per user per organization, states
  `drafting|question|ready|failed|started`, `version`, `project_id`). "Start the project" is
  `startFromPlan(ctx, user, org, {version})` in `commands/project-plan.ts`, route `POST /api/project-plan/start`,
  response `{projectId}`; the web (`pages/new-project/PlanView.tsx`) then navigates to `/p/{key}/board` and guards a
  double click itself.
- **Repository create/clone** (runner): `apps/runner/src/repo/create.ts` `RepoCreator` (A9: the runner's own gh via
  `privateGhFor`, a bare name gets the default owner via `resolveCreateName`, `repoLimit('create', ...)` before any gh
  call; then clone, **README first commit pushed**, idempotent per request record `repo-<requestId>.json`, reuses an
  empty repository the user owns). Failures are free text (`RepoCreateResult.error`). `apps/runner/src/repo/clone.ts`
  `RepoCloner` ("running it again finds the clone and answers already cloned"). Server: `repoSetupEvents`/
  `applyRepoCloneResult` in `commands/workstation-setup.ts`. A successful clone queues `env.ensure` at once.
- **Local code (A10, landed)** **(rev)**: `apps/runner/src/repo/local.ts` `LocalRepoCreator.run(RepoCreateLocalPayload)`
  makes a bare repository under the runner's `local-origins/`, clones it into the first repository root and always
  commits and pushes a README "Initial commit"; idempotent per `repo-local-<requestId>.json`. Server:
  `commands/local-repo.ts` `addLocalRepoIn` appends `RepoCreateRequested/Approved` and queues `repo.create_local`; its
  answer (`applyLocalRepoCreateResult`) calls `addRepoIn(..., {localWorkstationId})` and on failure raises a
  `repo_create_failed` Desk alert. The computer must announce `LOCAL_REPO_CAPABILITY` (`local-repo:1`).
- **First commit**: `apps/runner/src/git/empty-repo.ts` `makeInitialCommit` makes an *empty-tree* commit, pushes it
  never forced, and refuses when the clone or origin has a commit. `repoStartState` tells empty / branch missing.
  Commit identity: `git/identity.ts` `resolveCommitIdentity` (project Commit as, repo, global, system, last the GitHub
  profile kept at A9 sign-in).
- **Empty-repository Desk item**: `emptyRepoNoticeEvents` (`workstation-setup.ts`). It has two callers:
  `syncEmptyRepoNotices` from `applyEnvEnsureResult`, and the shift rejection in `commands/shifts.ts`.
  `queueInitialCommit` needs that item to exist.
- **Durable runner commands**: `runner-gateway/commands-queue.ts`. `enqueueRunnerCommand` writes `runner_commands`. On
  reconnect, `requeueSentCommands` puts every `sent` command back to `pending` except `AT_MOST_ONCE_COMMANDS`. A
  `command.result` is applied once (the `answering_at` claim in `handlers.ts`). Commands such as `repo.clone`,
  `repo.create` and `repo.initial_commit` are *terminal*: the handler calls `completeCommand(..., true)` and a failure is
  an answer (`ok:true, result.ok:false`), so they are never retried blindly. **This queue is the resume mechanism we
  need**: a runner killed mid-step gets the same command again after it reconnects.
- **Capabilities**: the runner lists strings in `hello` (e.g. `runs:3`, `project-plan:1`, `local-repo:1`). The server
  reads them from `workstation_capabilities`.
- **Starters (B1, landed)** **(rev)**: `packages/shared/src/stacks/catalogue.ts` `STARTERS` (twelve, ids in
  `STARTER_IDS`, the last is `empty`): `create { steps: (run argv, cwd parent|project, env) | (write path, text) }`,
  `identify { runtime, allOf }`, `start` = `http {argv, env, defaultPort, path, status 200, readyWithinSec}` |
  `process {argv, env, aliveSec}` | `none {reason}` (only `empty`), and `tools {tool, name, version}`.
  `stacks/command.ts` `commandText(steps, {name})` is the person-readable command. Runner:
  `toolchain/detect.ts` `identifyStarters(RepoView)`, `toolchain/starter-run.ts` `createStarter(starter, parent, name,
  exec)` (creates `parent/name`; throws `StarterError {phase, command, output}`), `installStarterDeps`. Nothing in
  production calls `createStarter` yet; B1's real test runs it through
  `toolBoxExecutor(realExecutor, depsBoxPlan(...))`, which is where starters must be created (DNS works there).
- **Tools (B2, landed)** **(rev)**: `apps/runner/src/toolbox/manager.ts` `ToolManager.ensure(needs: ToolNeed[], ctx:
  {projectId, orgId, policy})` returns per tool `reused | installed | held | approved | declined | refused (policy_never)
  | failed {code: download_failed | checksum_failed | unsupported | not_allowed, detail, percent?}` and raises the Desk
  item of kind tool itself. It is **only reached through `env.ensure`**: `runner.ts` `ensureEnv(payload, {toolsOnly,
  onlyTools, extraTools})` builds the guarded installer and box, and `toolchain/ensure.ts` calls the manager per tool and
  turns the outcome into a `ToolReport` with free-text `detail`. `percent` is declared but **never filled**. The org's
  policy travels in the payload (`toolPolicy`, `orgId`; server `orgToolPolicy`), the install access in `access`
  (`workstations.devops_access`).
- **Crews (B3, landed)**: `apps/server/src/commands/crews.ts` `hireCrewIn(ctx, tx, user, org, {crewId, projectId?,
  workstationId?, acknowledgeUnsandboxed?})` hires every slot in the caller's transaction and rethrows the first refusal
  as one `HttpError` with `details {crewId, slot, roleKey, name}`; returns `{crewId, workstationId, agentIds}` in slot
  order. Every preset (`solo`, `product`, `full`) starts with the BA slot.
- **Test copy**: `commands/runs.ts` `startRun(ctx, user, req, {testPlan, keep})` inserts `run_environments` and queues
  `run.start`. With `testPlan` the runner replays the plan with **no model call and no DevOps shift**. A duplicate is
  refused `already_running` with `details.envId`. States come back by `run.status` → `applyRunStatus`. A plan's
  dependency installs are `setup` steps (`RunSetupStep`); the run manager does not install dependencies by itself.
- **Handover**: `commands/ba-intake.ts` `baIntakeIn(ctx, tx, orgId, owner, {projectId, title, text})` makes a draft card
  and queues the BA's `spec_card` task inside the caller's transaction.
- **Acting user for system work**: `ceo/engine.ts` `ownerPrincipal` builds an `AuthSession['user']` from a user id.
- **Events/projections**: `packages/shared/src/events/*.ts` with `defineEvent`, projectors in
  `apps/server/src/projections/*.ts` registered in `projections/index.ts`. Migrations are numbered SQL files (latest
  3051 at review time).
- **Periodic work**: `dispatcher/dispatcher.ts` runs sub-passes through `this.safely(name, fn)`.
- **Web**: `/` = `Home` redirect. `/new` is B4's `pages/new-project/NewProject.tsx` (plan); B4's undrawn words live in
  `pages/new-project/words.ts`. `components/setup/SetupChecklist.tsx` is the old setup checklist and stays.

## 3. Options and choices

### 3.1 Where the job lives
- (a) **Server, event-sourced**: stream `bootstrap-<jobId>`, projections `bootstrap_jobs` and `bootstrap_steps`.
  **Chosen**: the API, the web and the audit read one record, and the runner can be killed at any time.
- (b) A runner-side job file: lost with the machine, invisible to the web while the runner is offline, and two places to
  reconcile. Rejected.

### 3.2 How machine steps reach the runner
- (a) **One new runner command `bootstrap.step` (`step` ∈ repository|tools|starter|commit), capability `bootstrap:1`,
  terminal answer** like `repo.clone`. The runner module `apps/runner/src/bootstrap/` reuses `RepoCreator`,
  `LocalRepoCreator`, `RepoCloner`, B2's tool path, B1's `createStarter` and a new `makeFirstCommit`. **Chosen**.
- (b) Re-use `repo.clone`/`repo.create_local`/`repo.initial_commit` with a job marker: `repo.initial_commit` needs the
  Desk item and makes an empty commit, `repo.clone` queues `env.ensure` too early, and `repo.create_local` raises its
  own Desk alert. Rejected.
- (c) The runner polls the job: a new channel and no gain over the durable queue. Rejected.

### 3.3 Resume
The durable queue already redelivers a `sent` command after a reconnect. Each executor **checks the world first** (clone
exists, repository exists on the host, starter files identify, origin has our commit), so a re-run reports done without
redoing work. The server ignores an answer whose `attempt` is not the step's current attempt. A dispatcher pass covers
lost commands. Server steps run **in the same transaction as their `BootstrapStepDone`**: either both commit or neither
does, so a re-run can never find half a project, half a crew or half the cards.

### 3.4 Skip and Try again
- Skip **only** `tools` ("Skip, install it later": agents ask for missing tools later through B2's Desk route) and
  `testcopy` (the team works without one). Not skippable: `project`, `repository`, `starter`, `commit`, `crew`,
  `handover`. The server answers 409 `not_skippable`.
- Try again only from `failed` (409 `not_failed` otherwise). It increments the attempt, puts the step back to `waiting`
  and runs the engine, and the job then continues by itself.
- Skip also only from `failed`. That matches the drawing: the button is only on the failed row.
- **(rev)** Steps that do not apply to the plan are **not applicable** from the start (4.1 `stepsNotApplicable`): they
  are stored as `skipped` with `facts.notApplicable = true` and never offer a button. This covers projects with no code
  (B4's `repository.kind = 'none'`), existing code (B6) and the `empty` starter.

### 3.5 Who writes the sentences
The runner answers with an **error code plus facts** (tool id, exit code, counts), never free text or URLs. The server
and web build the drawn sentences from **one words file** `packages/shared/src/bootstrap/words.ts`. This keeps
credentials and paths out of server records (criterion 8) and keeps every word in one place (criterion 9).

## 4. Design

### 4.1 Shared: `packages/shared/src/bootstrap/` (new, exported from the index)

`steps.ts`
```ts
export const BOOTSTRAP_STEPS = ['project','repository','tools','starter','commit','testcopy','crew','handover'] as const;
export type BootstrapStepKey = (typeof BOOTSTRAP_STEPS)[number];
export const STEP_SKIPPABLE: Record<BootstrapStepKey, boolean> = { project:false, repository:false, tools:true, starter:false, commit:false, testcopy:true, crew:false, handover:false };
export const STEP_WHERE: Record<BootstrapStepKey, 'server'|'runner'|'run'> = { project:'server', repository:'runner', tools:'runner', starter:'runner', commit:'runner', testcopy:'run', crew:'server', handover:'server' };
export const BootstrapStepStateSchema = z.enum(['waiting','running','done','failed','skipped']);
export const BootstrapJobStateSchema = z.enum(['running','failed','done']);
```

`derive.ts` (pure, unit-tested):
- `jobStateOf(steps)`: any `failed` → `failed`; all `done|skipped` → `done`; else `running`.
- `nextStepOf(steps)`: the first step in order whose state is not `done|skipped` (null when none).
- `canRetry(step) = state==='failed'`, `canSkip(step) = state==='failed' && STEP_SKIPPABLE[key]`.
- **(rev)** `stepsNotApplicable(spec): BootstrapStepKey[]`:
  - `repository.kind === 'none'` (no code): `repository, tools, starter, commit, testcopy`;
  - `repository.kind === 'existing'`: `starter, commit` (the code is there already), plus `testcopy` when
    `spec.starter.id` is null (the stack was not recognised), plus `tools` when `spec.tools` is empty;
  - `starter.id === 'empty'`: `testcopy` (B1: "Nothing to start: the repository is empty.");
  - `spec.tools` empty (every tool unticked on the plan): `tools`.

`errors.ts`: `BootstrapErrorCodeSchema = z.enum([...])`, with these codes:
`runner_offline, runner_too_old, runner_lost, not_signed_in, no_default_owner, outside_limit, repo_exists_other,
folder_exists, create_refused, clone_failed, download_failed, checksum_failed, tool_unsupported, tool_not_allowed,
tools_declined, tool_install_failed, starter_failed, starter_timeout, no_identity, push_refused, origin_unreachable,
repo_not_empty, start_failed, hire_refused, no_workstation, key_taken, no_ba, internal`.
**(rev)** added `no_default_owner` (A9 `resolveCreateName`), `clone_failed` (existing code), `tool_unsupported`,
`tool_install_failed` (B2 outcomes) and `no_workstation` (B3).
`BootstrapFactsSchema` is a strict object of optional, bounded fields: `toolId, toolsDone (int), toolsTotal (int),
percent (0..100), exitCode, slot, httpCode (string ≤40), repoFullName (owner/name ≤200), localFolder (≤200, `~`-relative
only), sha (hex), envId, agentIds (uuid[]), cardIds (uuid[]), refs (string[] ≤8), waitingOnDesk (int), notApplicable
(boolean), existing (boolean)`. `.strict()`: an unknown key is refused, so a credential cannot ride along in a field
nobody checks.

`spec.ts` **(rev)**: `BootstrapSpecSchema`, the job's frozen inputs, snapshotted from the B4 plan at start:
```ts
{ projectName, projectKey, workflowKey?: string, workingBranch: 'main', commitAs?: CommitAs,
  repository: { kind:'github', owner: string | null, name }      // B4 'new'; owner null = the runner's default owner (A9)
            | { kind:'local', name }                              // B4 'local' (A10)
            | { kind:'existing', remote, name }                   // B4 'existing' (B6)
            | { kind:'none' },                                    // no code
  builtWith: { id: string, name: string },                        // B4 builtWith.chosen and its catalogue name
  starter: { id: StarterId | null },                              // null: a no-code option, or an unrecognised existing repo
  tools: Array<{ id, version, label }>,                           // plan tools with install:true; version and label from STARTERS[...].tools
  workstationId, crewId: CrewId,
  firstCards: Array<{ title, description }> /* 1..8 */ }
```
`specFromPlan(plan: ProjectPlan): BootstrapSpec` is the **only** place that reads B4/B1/B3 shapes:
`workflowKey = builtWithOption(chosen)?.workflowKey ?? undefined`; `starter.id = isStarterId(chosen) ? chosen : null`;
`tools` = `plan.tools.filter(t => t.install)` joined with the starter's `tools` (`tool` → id, `version`, `name` → label);
`crewId = plan.crew.preset`; `workstationId = plan.runsOn.workstationId`. Visibility is always `private` (the drawn
subtitle; B4 has no visibility field).

`words.ts`: the titles and subtitles from 2.1. **(rev)** The starter subtitle is
`commandText(starter.create.steps, { name: repoName })` (B1); for `empty` it is the undrawn "Nothing to create: the
repository starts empty." The repository subtitle is `facts.repoFullName` once known, else `{owner}/{name}` or, with no
owner, `{name}`; always followed by ", private". Also `failureText(step, code, facts) → { title, body }` (np-07
pattern), `homeCardText`, and the undrawn words of 4.9. No other file has a bootstrap sentence.

`api.ts`:
```ts
BootstrapStepDto = { key, position, state, attempt, title, subtitle, mono: boolean, notApplicable: boolean,
  error?: { code, title, body }, lastError?: { code, at }, canRetry, canSkip,
  needsYou?: { kind:'desk', count } | { kind:'computer_offline', computer },
  startedAt?, finishedAt?, updatedAt }
BootstrapJobDto = { id, orgId, projectId, projectKey, projectName, state, startedAt, finishedAt?, doneCount, steps: BootstrapStepDto[],
  ready?: { boardPath, testCopy?: { envId }, baName, firstCardRef?, deskCount } }
```
**(rev)** No new start request type: B4's `POST /api/project-plan/start` (`{version}`) stays the entry point and its
response grows to `{ projectId, jobId }` (`StartFromPlanResponseSchema` in shared, `jobId` added).

`run-plan.ts` **(rev)**: `runPlanForStarter(starter: Starter, repoId, slug): RunPlan | null` maps B1's `start`:
- `http` → one service `app`: `cmd` = `fillArgv(start.argv, {name: slug})` with `{port}` written as the plan template
  `${port}` (same for `env`), `ports: [{ name: 'web', default: start.defaultPort }]`,
  `health: { kind: 'http', url: 'http://127.0.0.1:${port}' + start.path, expect: '2xx' }`,
  `startTimeoutSec: start.readyWithinSec`. The builder checks that the run manager expands `${port}` in the health URL;
  if not, use `{ kind: 'tcp', port: 'web' }`.
- `process` → `health: { kind: 'none', graceSec: min(start.aliveSec, 300) }`.
- `none` → `null` (the step is not applicable).
- `setup`: one step `install` with the dependency command of the starter's runtime, from a small table
  `STARTER_DEPS_CMD` in this file (npm install, uv sync, bundle install, composer install, dotnet restore,
  go mod download). A runner unit test asserts it equals what `STACKS[runtime].deps` returns for each starter's fixture,
  so the two cannot drift. Run worktrees are fresh checkouts and the run manager installs nothing by itself.

`protocol` (in `packages/shared/src/protocol/runner.ts`): add `'bootstrap.step'` to the command names and
`CommandPayloadSchemas`, plus `BOOTSTRAP_CAPABILITY = 'bootstrap:1'`.
```ts
BootstrapStepPayload = { jobId, step: 'repository'|'tools'|'starter'|'commit', attempt: int, projectId, projectKey, projectName,
  repository: BootstrapSpec['repository'], workingBranch, commitAs?, signOff?: boolean,
  starter?: { id: StarterId }, repoName?: string,
  tools?: Array<{ id, version }>,
  // (rev) tools step only, as env.ensure carries them today:
  orgId?, toolPolicy?: ToolPolicy, access?: DevOpsAccess,
  repoRemoteUrlNormalized?: string, repoId?: uuid }
BootstrapStepResult = { ok: true, held?: true, facts: BootstrapFacts & { remoteUrl?: string /* repository step only */ } }
                    | { ok: false, code: BootstrapErrorCode, facts: BootstrapFacts }
```
`remoteUrl` for GitHub is checked on the server with the existing `assertRemoteUrl` + `normalizeRemoteUrl` (no user
info allowed), as for any added repository. For local code it is the bare repository path that A10 already stores
(`addRepoIn(..., {localWorkstationId})`, which skips `assertRemoteUrl`): a path, not a credential.

### 4.2 Events and data

`packages/shared/src/events/bootstrap.ts` (add `bootstrap: (id) => \`bootstrap-${id}\`` to `streamId`):
- `BootstrapJobStarted { jobId, orgId, projectId, startedBy, workstationId, draftId, spec, notApplicable: BootstrapStepKey[] }` **(rev: notApplicable)**
- `BootstrapStepStarted { jobId, step, attempt, commandId?, envId? }`
- `BootstrapStepDone { jobId, step, attempt, facts }`
- `BootstrapStepFailed { jobId, step, attempt, code, facts }`
- `BootstrapStepNeedsYou { jobId, step, attempt, waitingOnDesk }` (tools under Strict, see 4.5)
- `BootstrapStepRetried { jobId, step, attempt /* new */, by }`
- `BootstrapStepSkipped { jobId, step, by }`
- `BootstrapJobFinished { jobId }`

Migration `apps/server/migrations/3052_bootstrap_jobs.sql` (take the next free number when building):
```sql
CREATE TABLE bootstrap_jobs (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id uuid NOT NULL UNIQUE,          -- reserved at start; the projects row appears at step 1 (no FK)
  started_by uuid NOT NULL REFERENCES users(id), workstation_id uuid NOT NULL,
  draft_id uuid UNIQUE,                     -- (rev) one job per B4 draft; project_plan_drafts is operational, so no FK
  spec jsonb NOT NULL, state text NOT NULL DEFAULT 'running',
  created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, finished_at timestamptz);
CREATE INDEX bootstrap_jobs_open ON bootstrap_jobs(org_id) WHERE state <> 'done';
CREATE TABLE bootstrap_steps (
  job_id uuid NOT NULL REFERENCES bootstrap_jobs(id) ON DELETE CASCADE, step text NOT NULL, position int NOT NULL,
  state text NOT NULL DEFAULT 'waiting', attempt int NOT NULL DEFAULT 1, command_id uuid,
  error_code text, error_facts jsonb, error_at timestamptz, facts jsonb NOT NULL DEFAULT '{}', waiting_on_desk int,
  started_at timestamptz, finished_at timestamptz, updated_at timestamptz NOT NULL,
  PRIMARY KEY (job_id, step));
```
Projector `apps/server/src/projections/bootstrap.ts`: `BootstrapJobStarted` inserts the job and its eight rows:
`waiting`, or **(rev)** `skipped` with `facts = {"notApplicable": true}` for the keys in `notApplicable`. `StepStarted` →
`running`, `started_at`. `Done` → `done`, facts, `finished_at`. `Failed` → `failed`, `error_code`, `error_facts`,
`error_at`, `finished_at`. `Retried` → `waiting`, `attempt`, clears the times. `Skipped` → `skipped`. After each step
event it recomputes `bootstrap_jobs.state` with `jobStateOf`. `JobFinished` sets `finished_at`. Add both tables to the
projection rebuild list (`projections/rebuild.ts`). "Last error is kept" (criterion 2): `error_code`/`error_facts`/
`error_at` are only written by `Failed`, so the API returns the last error of every step (`lastError`). The DTO's `error`
(the drawn callout) is shown only while the step is `failed`. The full history stays in the stream.

### 4.3 Server engine: `apps/server/src/bootstrap/` (new)

`start.ts` **(rev)** `startBootstrap(ctx, user, org, {version})` **replaces the body of B4's `startFromPlan`** (same
route, same `{version}` request, same Owner/Admin check `assertManager`):
1. One `withAppendTx`: lock the user's draft row (`SELECT ... FROM project_plan_drafts WHERE org_id=$1 AND user_id=$2
   ORDER BY updated_at DESC LIMIT 1 FOR UPDATE`).
   - Draft `started` and a job with `draft_id = draft.id` exists, and the caller's `version` is the started version
     minus one → return `{projectId, jobId}` of that job (a second click or a concurrent request gives one job).
   - Draft not open, version differs → today's `plan_changed` / `no_plan_draft`; state not `ready` → `plan_not_ready`.
2. `p = checkPlan(tx, user, org, d.plan)` (B4's own re-check, unchanged), then `spec = specFromPlan(p)`, validated.
3. Refusals before anything is created (400/409): key taken, project limit, workstation not the user's or not active,
   workstation without `bootstrap:1` (`runner_too_old`, "Update the Guildwise app on {computer}"), and for
   `repository.kind = 'local'` a workstation without `local-repo:1` (the same check as A10's `localComputer`).
4. Same transaction: `jobId = randomUUID()`, `projectId = randomUUID()`, append `BootstrapJobStarted {spec,
   notApplicable: stepsNotApplicable(spec)}`, and `UPDATE project_plan_drafts SET state='started', project_id=$2,
   version=version+1` as today. After commit, `advanceBootstrap(ctx, jobId)`. Return `{projectId, jobId}`.
B4's direct `createProject` call goes away; the old New project dialog keeps calling `createProject` unchanged. If B6
(GWP-238, built just before this card in the same group) adds work to `startFromPlan` for `kind:'existing'` (adding the
repository, queueing the clone), that work moves into the `repository` step (below), not into the start.

`engine.ts` `advanceBootstrap(ctx, jobId)` loops until it reaches a step it has to wait for:
1. In a transaction, `SELECT ... FROM bootstrap_jobs WHERE id=$1 FOR UPDATE` (serialises every caller: pass, result
   handler, route). Read the steps. Stop if the job is `failed` or `done` (append `BootstrapJobFinished` once when all
   steps are done or skipped).
2. `s = nextStepOf(steps)`. If `s.state==='running'`, wait (its answer or the pass moves it). If `waiting`:
   - **server step** (`project`, `crew`, `handover`): append `StepStarted`, then run `serverSteps[s.key](ctx, tx, job)`
     and append `StepDone` **in the same transaction**. If it throws an `HttpError`, roll back, and in a new transaction
     append `StepStarted` + `StepFailed {code: mapHttp(err.code), facts}`.
   - **runner step**: workstation not connected → append `StepStarted` and leave it running; the DTO shows
     `needsYou: computer_offline` and the queued command waits in the durable queue. Then
     `enqueueRunnerCommand(tx, ws, 'bootstrap.step', payloadFor(job, s))` and append `StepStarted {commandId}`. After
     commit, call `deliver(ctx,[ws])`. **(rev)** For `repository` with `kind:'existing'`, first add the repository row
     (`addRepoIn` with the plan's checked remote, skipped when `project_repos` already has that
     `remote_url_normalized`) in the same transaction, so the runner clones a repository the project already knows.
     For `tools`, `payloadFor` adds `orgId`, `toolPolicy = orgToolPolicy(tx, orgId)`, `access =
     workstations.devops_access` and the repository (`repoId`, `remoteUrlNormalized`), as `environmentRequestEvents`
     does for `env.ensure`.
   - **testcopy**: call `startRunIn(...)` (4.6) and append `StepStarted {envId}` in the same transaction.
3. Push a browser refresh: `ctx.services.browser.sendToUser(startedBy, {type:'bootstrap.changed', jobId})` when such a
   message type is cheap to add. Otherwise the web polls (4.7).

`server-steps.ts`:
- `project`: if `projects` has `id = job.project_id` → done (resume). Else `createProjectIn(ctx, tx, user, org, input,
  projectId)`. This is a **new export extracted from `createProject`**, with the body unchanged (including A10's
  `code` branch), so `createProject` calls `createProjectIn(..., randomUUID())` and behaves exactly as today. Input:
  `{key, name, workflowKey, workingBranch, commitAs}` from the spec, **never `code`** (the local folder is the
  repository step's work). Key taken now → `key_taken`.
- `crew`: if `agents` already hold the crew for this project (`allowed_project_ids @> [projectId]`, roles cover the
  preset, created after the job started) → done with those ids. Else B3's `hireCrewIn(ctx, tx, user, org, {crewId,
  projectId, workstationId})`. Facts `{agentIds}`. B3's refusal carries `details.slot` → `hire_refused`, `facts.slot`,
  `facts.httpCode`; `no_workstation` → `no_workstation`.
- `handover`: find the active BA agent of the crew (the first id of the crew step facts: every preset starts with the BA
  slot; check `role_key='ba'`). None → `no_ba`. For each spec first card in order, `baIntakeIn(ctx, tx, orgId, user,
  {projectId, title, text: description})`. Facts `{cardIds, refs}`.
- `repository` server half, applied with the runner's success answer in one transaction: GitHub →
  `addRepoIn(ctx, tx, project, {name, remoteUrl, workingBranch, forge}, userActor(startedBy))`; **(rev)** local →
  `addRepoIn(..., {localWorkstationId: job.workstation_id})` exactly as `applyLocalRepoCreateResult` does, but **without**
  `addLocalRepoIn`, `repo_requests` rows or its failure Desk alert (the job is the record); existing → nothing (the row
  was added at `StepStarted`). Skip the insert when `project_repos` already has that `remote_url_normalized`
  (a redelivered answer).

`result.ts` `applyBootstrapStepResult(ctx, workstationId, payload, ok, result, error)`, routed in
`runner-gateway/handlers.ts` `applyCommandResult` as a **terminal** command (`completeCommand(..., true)` first, like
`repo.clone`):
- Ignore it when the job or step is gone, the step is not `running`, or `payload.attempt !== step.attempt`.
- `ok && result.ok && !result.held` → `StepDone {facts}` (plus the repository server half). Then, **after `commit` is
  done** (or after `repository` when `commit` is not applicable, i.e. existing code), queue `env.ensure` with
  `environmentRequestEvents(ctx, tx, projectId, ws, 'bootstrap')` (new reason value). Then `advanceBootstrap`.
- `result.held` (tools waiting on the Desk, 4.5) → `StepNeedsYou {waitingOnDesk}`; the step stays `running`.
- `result.ok===false` → `StepFailed {code, facts}`. A transport failure → `StepFailed {code:'internal'}`. The runner's
  free-text `error` is **not stored** in the job; it goes to the server log only.

`pass.ts` `bootstrapPass(ctx)`, a dispatcher sub-pass (`this.safely('bootstrap', ...)`), throttled to once a minute. For
each job in state `running`:
- a `running` runner step whose command row is `failed` (attempt limit) or missing → `StepFailed {code:'runner_lost'}`;
- `running` testcopy: read `run_environments.state` of `facts.envId`: `healthy` → done; `failed`/`stopped` →
  `start_failed` (the `applyRunStatus` hook does this live; the pass is the backstop);
- `running` tools with `waiting_on_desk > 0` and no open B2 tool Desk item for this project left → send the `tools` step
  again (same attempt) so the runner installs what was approved;
- a `waiting` step with nothing running (a crash between transactions) → `advanceBootstrap`.

`routes/bootstrap.ts`, all behind `requireOrg`. The caller must be the job's starter or an org Owner/Admin; anyone else
gets 404.
- **(rev)** Start stays `POST /api/project-plan/start` (B4) → `{projectId, jobId}`.
- `GET /api/bootstrap-jobs/:id` → `BootstrapJobDto`. Titles, subtitles and errors are built with `words.ts` from the
  spec and facts; agent names come from the agents table; the computer name from `workstations`.
- `GET /api/bootstrap-jobs?open=1` → the org's jobs that are not `done` (Home, board card).
- `POST /api/bootstrap-jobs/:id/steps/:step/retry` → 409 `not_failed` unless failed; else `BootstrapStepRetried` +
  `advanceBootstrap`.
- `POST /api/bootstrap-jobs/:id/steps/:step/skip` → 409 `not_skippable` / `not_failed`; else `BootstrapStepSkipped` +
  `advanceBootstrap`.
- `POST /api/bootstrap-jobs/:id/steps/:step/ask-atlas` → `createDevOpsRequestIn(ctx, tx, {workstationId, orgId,
  summary: words.askAtlas(step, code, facts), requestedBy: user, origin:'workstation', context:{projectId,
  workstationId, requestKind:'bootstrap', jobId, step}})`. Only offered on a failed step.

**Desk guard (B5r)**: `emptyRepoNoticeEvents` returns `[]` when `EXISTS (SELECT 1 FROM bootstrap_jobs WHERE
project_id=$1)`. That one guard covers both callers and every later time. A project made the old way has no job row, so
it behaves as today. Also `environmentRequestEvents` returns `[]` for reasons `repo_cloned`/`repo_found` while the
project's job has not finished `commit` (done, or not applicable), so the runner does not try tools or report an empty
repository before the job's own steps. The `bootstrap`, `manual` and `tool_approved` reasons are always allowed.

### 4.4 Runner: `apps/runner/src/bootstrap/` (new)

`index.ts` `BootstrapExecutor.run(p: BootstrapStepPayload): Promise<BootstrapStepResult>` dispatches by `p.step`,
inside `withRepoLock` on the clone path when it is known. `runner.ts`: add `'bootstrap.step'` to the command switch next
to `repo.clone` (`done(true, await this.bootstrap.run(parse(payload)))`; every refusal is an answer) and add
`BOOTSTRAP_CAPABILITY` to the `hello` capabilities. **Not** in `AT_MOST_ONCE_COMMANDS`: redelivery is the resume path.
Each file below **checks the world first**:

- `repository.ts`:
  - GitHub: run `RepoCreator` with a **new option `firstCommit:false`** (create on the host, clone, no README, no push),
    request id = `jobId` so a re-run reads the record `repo-<jobId>.json`. A9's `resolveCreateName` (default owner for a
    bare name) and `repoLimit` already run inside `RepoCreator.create`. Before creating, it checks: a clone with that
    origin already exists → done; the repository exists on the host, is empty and the user's own → reuse; it exists and
    its only history is this job's commit (resume after `commit`) → done; anything else → `repo_exists_other`.
    **(rev)** `RepoCreator`'s failures are free text, so add an optional `code` to its failure results (internal type;
    `RepoCreateResultSchema` gains an optional `code` that the old `repo.create` handler ignores): `no_default_owner`
    (`resolveCreateName` refused), `outside_limit` (`repoLimit` refused), `not_signed_in` (no private gh login for the
    host), `repo_exists_other`, `create_refused` (any other gh failure). The executor maps the code; the stderr stays in
    the runner log. Facts `{repoFullName}`; result `remoteUrl` = the https URL. Calls `afterClone()` so the next
    `repos.report` binds the clone.
  - **(rev)** Local (A10, landed): `LocalRepoCreator.run({requestId: jobId, name, projectKey, projectName, branch,
    commitAs, firstCommit: false})` with a **new optional `firstCommit` (default true) on `RepoCreateLocalPayload` and
    `LocalRepoCreator`**: when false the README commit and push are skipped (the bare repository and the clone stay,
    with HEAD pointed at the working branch). Its record and the per-request bare folder make a re-run idempotent.
    Failures map to `folder_exists` (target exists and is not this clone) and `create_refused`. Facts `{localFolder}`
    (`~`-relative display of the clone path); result `remoteUrl` = the bare path.
  - **(rev)** Existing (B6): `RepoCloner` with the project's repository (already added by the server); "already
    cloned" → done. Failure → `clone_failed` (or `not_signed_in` / `outside_limit` from A9's checks). Facts
    `{repoFullName, existing: true}`. Use whatever B6's merged code queues for the clone if it differs.
- `tools.ts` **(rev)**: B2's manager is only reachable through `ensureEnv`, which builds the guarded installer and the
  recipe box. The executor calls `ensureEnv(envPayload, { toolsOnly: true, onlyTools: ids, extraTools: ids,
  onToolOutcome })`, where `envPayload` is an `EnvEnsurePayload` built from the step payload (`requestId = jobId`-derived
  uuid, `projectId`, the one repository, `access`, `toolPolicy`, `orgId`) and **`onToolOutcome` is a new optional
  collector in `EnsureEnvOpts`, threaded into `ensure.ts` deps**, which receives each raw `ToolOutcome` next to the
  existing `ToolReport` (no behaviour change for `env.ensure`). Mapping, worst first: any `failed download_failed` →
  `download_failed {toolId, percent?, toolsDone, toolsTotal}`; `checksum_failed` → `checksum_failed {toolId}`;
  `unsupported` → `tool_unsupported {toolId}`; `not_allowed` or `refused` → `tool_not_allowed {toolId}`; `declined` →
  `tools_declined {toolId}`; a `ToolReport` `failed` with no outcome (an approved off-list tool's own resolver failed,
  or the "outside the box" block) → `tool_install_failed {toolId}`; any `held` (and nothing failed) → `ok, held,
  waitingOnDesk = n`; every tool `ok`/`installed` → done `{toolsDone, toolsTotal}`. `percent` is passed through only
  when B2 fills it (today it never does).
- `starter.ts` **(rev)**: `identifyStarters(viewOf(clone))` already contains `p.starter.id` → done (resume). The folder
  has files other than `.git` and does not identify → `folder_exists`. Else `createStarter(STARTERS[id], tmpParent,
  repoName, exec)` with `exec = toolBoxExecutor(this.exec, depsBoxPlan(...))` (the deps box, as B1's real test and
  `ensureEnv` build it, inside the same env lock), in a fresh sibling temp folder; then move the created files into the
  clone (the create commands want a new folder; the clone already has `.git`; a nested `.git` the creator made is
  dropped). Then `installStarterDeps` is **not** run (the lockfile the creator wrote is enough to commit; agents and the
  test copy install). `StarterError` → `starter_failed {exitCode}`; a timed-out step → `starter_timeout`. The output is
  kept in the runner's bootstrap log for "Ask Atlas to look". `empty` → done at once (nothing to create; its catalogue
  step is a `git init` the clone already did).
- `commit.ts` + `git/first-commit.ts` `makeFirstCommit({repo, branch, identity, auth, message, signOff, marker})`. A
  sibling of `makeInitialCommit`, which stays unchanged. If origin's branch tip carries the trailer
  `Bootstrap-Job: <jobId>` → done with that sha (resume). If origin has any other commit → `repo_not_empty`. Otherwise
  `git add -A` of the starter (respecting its `.gitignore`), commit with the message "First version, built with
  Guildwise" plus the trailer and `Signed-off-by` when on, **(rev)** with `--allow-empty` when there is nothing to add
  (the `empty` starter, so the working branch exists and no empty-repository item is ever needed), using
  `resolveCommitIdentity(p.commitAs)` (A9's profile identity is its last level; none → `no_identity`), then push
  through `withMergeRepo`/`pushFrom`, never forced (refused → `push_refused`; unreachable → `origin_unreachable`). For
  local: the push goes to the bare origin. Facts `{sha}`.
- Mock runtime (E2E): when the runner runs with the mock runtime and `config.runtimes.mock.bootstrapFail` is set (e.g.
  `"tools:download_failed"`), the tools step answers that failure on attempt 1 and succeeds on the next attempt.

No credential leaves the runner: the payload has no secret, the result is the strict schema of 4.1, and `remoteUrl` is
checked for user info on the server.

### 4.5 Tools under Strict (and off-list tools)
B2 decides per tool: install now, or a Desk item of kind `tool` (w-05). When any tool waits on the Desk, the step stays
**running** with `needsYou {kind:'desk', count}`. The row shows the undrawn line "Waiting for your answer on the Desk
({n})" and an "Open Desk" link (4.9). The pass sends the step again when those items are resolved; the re-run installs
what was approved (idempotent: installed tools are reused). A decline ends in `tools_declined`, and the user can Skip
("Skip, install it later") or Try again.

### 4.6 Test copy
Extract `startRunIn(ctx, tx, user, req, opts)` from `startRun` (`commands/runs.ts`) with the body unchanged; `startRun`
= `withAppendTx(startRunIn)` + deliver + `getRun`, as today. The bootstrap `testcopy` step calls it with
`{projectId, workstationId}` and `{testPlan: runPlanForStarter(starter, repoId, repoName), keep: true}`, so it is a
replay with no model call and no DevOps shift. Resume and idempotency: when `facts.envId` exists and the environment is
live, the step waits on it. `already_running` returns its `details.envId`, which is adopted. Hook: in `applyRunStatus`,
after the row update, call `bootstrapOnRunState(ctx, tx, envId, state)`: `healthy` → `StepDone {envId}`; `failed` →
`StepFailed start_failed`. A starter with nothing to start (`empty`) or no starter is not applicable (3.4). The address
only the owner can open is B7's; np-08 shows "Runs on {computer}" until B7 lands.

### 4.7 Web

New route `/new/:jobId` (beside B4's `/new`), page `apps/web/src/pages/new-project/SettingUp.tsx`. **(rev)** B4's
`PlanView` start `onSuccess` navigates to `/new/{jobId}` instead of `/p/{key}/board` (it keeps its own double-click
guard).
- `useBootstrapJob(jobId)` (`api/queries/bootstrap.ts`): `refetchInterval` 2 s while `running`, 10 s while `failed`,
  off when `done`. It also invalidates on a `bootstrap.changed` browser message if 4.3 adds one.
- `running|failed`: h1 "Setting up {name}", the lead text, the progress bar (`doneCount/8`, skipped counts as done) and
  `BootstrapStepList`.
- `BootstrapStepList` / `BootstrapStepRow` (`components/bootstrap/`): one row per step with the prototype classes
  `check ok|run|bad|wait` (+ `skip`, 4.9). The subtitle is monospace for `starter`. A failed row has the danger callout
  `{error.title}` / `{error.body}`, then **Try again** (primary), **Skip, install it later** for tools or the undrawn
  testcopy label (4.9), shown only when `canSkip`, and **Ask Atlas to look**, which shows the drawn toast. `needsYou`
  shows its line under the subtitle. A not-applicable row shows the undrawn line of 4.9 and no button. While pending,
  the button is busy and the rest disabled; a 409 shows `ErrorBox` and refetches.
- `done` → np-08 `SetupReady` inside the same page: "{name} is running", sub "Three minutes ago this was one sentence.
  The starter app is live on a test address and {BA} is writing the first card." (the drawn words; when the test copy
  was skipped or not applicable, the undrawn variant in 4.9), the starter preview (B7's address when present), the two
  activity rows, "{n} things already need you" + Open Desk, "What was set up" (Code: the repo full name or
  "On {computer}"; Built with: `spec.builtWith.name`; Team: the names + DevOps; Tools: "{n} installed on {computer}"),
  and "Open the project" → the board.
- "Save and close" (drawn on np-06/np-07) → `/` (the job keeps running).

Home progress: `BootstrapProgressCard` (`components/bootstrap/`), the w-01 "Finish setting up" card pattern: title
"Setting up {name}", line "{done} of 8 steps done" (failed: "{step title} needs you"), the 8-segment `steps` bar, and
**Continue** → `/new/:jobId`. It uses `useOpenBootstrapJobs()` (the `?open=1` list) and is rendered by:
- `Home` (router.tsx): while the list is pending, the skeleton. With an open job, `Home` redirects to that project's
  board instead of the last one (so "Home" lands where the progress is).
- `Board` page header area: the card for that project's open job.
- The real Home of D2 mounts the same card when it lands.
The card disappears when the job is `done` because the list no longer returns it (criterion 6).

Words: every string comes from `words.ts` (shared) or B4's `pages/new-project/words.ts` for B4's own screens.

### 4.8 The analyst's line (pronoun)
The drawn subtitle is "She writes the first four cards". We do not know the BA's pronouns. Use **"{BA name} writes the
first {count-word} cards"** (e.g. "Margaret writes the first four cards"). This is the only deliberate change from a
drawn word; it is listed in 4.9 for the owner.

### 4.9 Undrawn words (one file, pending owner confirmation, as for B3/B4/B6)
- Handover subtitle: "{BA} writes the first {n} cards" (4.8).
- Skip label for the test copy: "Skip, start it later".
- Skipped row line: "Skipped. {Agents ask for it on the Desk when they need it. | You can start a test copy from the
  project later.}"
- **(rev)** Not-applicable row line: "Not needed for this project." Starter subtitle for `empty`: "Nothing to create:
  the repository starts empty." Repository title for existing code: "Copy the code to {computer}", subtitle
  `{owner}/{repo}` (B6 may already name this; use its words if it does).
- Computer offline while a runner step waits: "Waiting for {computer} to come back online. The step carries on by
  itself."
- Tools waiting on Desk: "Waiting for your answer on the Desk ({n})" + "Open Desk".
- Ready page when the test copy was skipped or not applicable: "Three minutes ago this was one sentence. {BA} is
  writing the first card."
- Home card: "Setting up {name}", "{done} of 8 steps done", "{Step title} needs you", "Continue".
- Failure sentences (title / body), keyed by code; the tools ones follow np-07:
  - `download_failed`: "The {tool plain name} did not download." / with `percent`: "The connection dropped at
    {percent}%. Nothing is broken; the other tools are installed." **(rev)** without `percent` (B2 does not report it
    today): "The download stopped. Nothing is broken; the other tools are installed." (when `toolsDone < toolsTotal -
    1`: "…; {toolsDone} of {toolsTotal} tools are installed."). Plain names: `playwright-browser` → "browser for
    tests", others → the trusted-list label.
  - `checksum_failed`: "The {tool} download did not match its checksum." / "Nothing was installed. Try again; if it
    happens again, ask Atlas to look."
  - **(rev)** `tool_unsupported`: "{tool} cannot be installed on {computer}." / "Skip it for now, or ask Atlas to
    look." `tool_install_failed`: "{tool} was not installed." / "Nothing is broken. Try again, or ask Atlas to look."
  - `not_signed_in`: "Guildwise is not signed in to GitHub on {computer}." / "Connect your code, then try again."
  - **(rev)** `no_default_owner`: "Guildwise does not know where to create new repositories." / "Pick it under
    Settings, Code hosting, then try again."
  - `outside_limit`: "{owner}/{repo} is outside where the team may work." / "Change it under Settings, Code hosting,
    then try again."
  - `repo_exists_other`: "{owner}/{repo} already exists and has code in it." / "Nothing was changed. Pick another name
    on the plan, or ask Atlas to look."
  - **(rev)** `clone_failed`: "{owner}/{repo} could not be copied to {computer}." / "Nothing was changed. Try again, or
    ask Atlas to look."
  - `starter_failed` / `starter_timeout`: "The starter app was not created." / "{command} stopped with an error (code
    {exitCode}). Nothing was saved. Ask Atlas to look, or try again."
  - `no_identity`: "There is no name to commit as." / "Set Commit as in the project settings, then try again."
  - `push_refused` / `origin_unreachable` / `repo_not_empty`: "The first version was not saved to {owner}/{repo}." + one
    plain reason each.
  - `start_failed`: "The test copy did not start." / "Atlas can look at why; the team can work without it."
  - `hire_refused`: "The team was not hired." / "{slot} could not be hired ({reason word}). Nothing was hired."
  - `runner_offline`, `runner_too_old`, `runner_lost`, `key_taken`, `no_ba`, `no_workstation`, `internal`: one plain
    sentence each.

## 5. Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Clean machine, booking-site plan, all eight steps in order, project "running", all done on the setup page | 4.3 engine order (`nextStepOf`), server steps 4.3, runner 4.4, test copy 4.6, np-08 page 4.7 |
| Each step: stored state, last error, timestamps, readable via API and visible | 4.2 tables and events, `GET /api/bootstrap-jobs/:id`, 4.7 rows |
| Kill the runner mid-step, restart → same job resumes at that step, no duplicates | 3.3; durable queue redelivery; executors check the world first (4.4); stale attempts ignored; server steps atomic with `Done`; reserved `projectId`; creator records keyed by `jobId`; commit trailer |
| Forced tool-download failure → drawn failed state; Try again → continues by itself | 4.4 `download_failed` facts, 4.9 np-07 words, 4.3 retry route + `advanceBootstrap`; mock fault 4.4 |
| Skip only on safe steps; skipping continues | `STEP_SKIPPABLE` (tools, testcopy), 409 otherwise, `canSkip` in the DTO, 4.7 |
| Home shows progress until done | 4.7 `BootstrapProgressCard`, open-jobs list |
| No empty-repository Desk item for bootstrap projects; old way unchanged | 4.3 guard in `emptyRepoNoticeEvents` + `environmentRequestEvents` reasons; `--allow-empty` first commit for `empty` |
| Machine steps on the runner; no sign-in on the server; no model call | 4.4; strict result schema (4.1); test copy by plan replay (4.6); handover queues the BA task (the BA runs on the runner) |
| Drawn states and screen words | 4.7 rows match the prototype classes; `words.ts`; 4.8/4.9 deviations listed |
| Old paths unchanged | `createProject` (incl. A10 `code`), `startRun`, `makeInitialCommit`, `repo.initial_commit`, `repo.create`, `repo.create_local`, `env.ensure`, `hireAgent`, `hireCrew`, New project dialog, installer, SSH untouched (only `In` extractions and default-on options) |
| User guide | 6 |

## 6. Docs (part D)

`docs/USER-GUIDE.md` section 3.6 "Create your first project" (after B4's plan text): "Start the project", the eight steps
in a table (screen title, what happens, where it runs: Guildwise or your computer), "Leave this page if you like", where
Home shows progress, steps that are not needed for a project with no code or existing code, what each failed step means
and what to do (Try again; Skip, install it later; Skip, start it later; Ask Atlas to look), and that a project created
this way never shows the empty-repository Desk item. `docs/RUNNER.md`: the `bootstrap.step` command, its capability and
the "check the world first" rule. `docs/ARCHITECTURE.md` section 11.3 (durable commands): bootstrap as an example of a
terminal, redelivered command.

## 7. Split into build parts (one builder, in order, commit after each)

| Part | Content | Size |
| --- | --- | --- |
| A | Shared `bootstrap/` (steps, derive, errors, spec, words, api, run-plan), events, protocol + capability; migration, projector, rebuild list; `createProjectIn` and `startRunIn` extractions; engine, server steps, result handler, pass, routes; Desk and env guards; B4 `startFromPlan` body switched to `startBootstrap` | large |
| B | Runner `bootstrap/` executors, `RepoCreator firstCommit:false` + failure codes, `LocalRepoCreator firstCommit:false`, `EnsureEnvOpts.onToolOutcome`, `makeFirstCommit`, `runner.ts` routing + capability, mock fault | medium |
| C | Web `/new/:jobId` (np-06/07/08), `PlanView` navigation, step list, Home redirect + `BootstrapProgressCard` on Home and board, queries and MSW handlers | medium |
| D | User guide, RUNNER.md, ARCHITECTURE.md | small |

E2E specs are the tester's (new specs only). B4's E2E for "Start the project opens the new board" now lands on
`/new/{jobId}`: that existing spec change is recorded for the tester.

## 8. Test plan for the builder (unit)

Shared: `jobStateOf`/`nextStepOf`/`canSkip`/`canRetry` truth tables; `stepsNotApplicable` for no-code, existing (with
and without a recognised starter), `empty` and no tools; `BootstrapFactsSchema` refuses unknown keys and over-long
values; `failureText` for every code (with and without `percent`); `specFromPlan` on B4's fixture plans (code, local,
no code); `runPlanForStarter` for each B1 starter (null for `empty`).
Server (`apps/server/test/bootstrap*.test.ts`): start → job + 8 rows (not-applicable ones skipped); a second start with
the same version → the same job; the draft is `started`. Project step creates one project with the reserved id; run it
again → no second project. Crew via `hireCrewIn`; a refusal → `failed hire_refused`, no agents. Handover → N draft
cards + BA tasks. Runner step queued with `attempt`; an answer with an old attempt is ignored; an answer after the job
failed is ignored. Retry only from failed; skip only tools/testcopy and only failed; after retry/skip the next step
starts. Repository answer adds one `project_repos` row (GitHub and local with `localWorkstationId`, no `repo_requests`
row, no Desk alert); a redelivered answer adds none. `env.ensure` is queued after `commit`, not after `repository`.
Test copy: healthy → done, failed → `start_failed`, `already_running` adopted. Pass: lost command → `runner_lost`; tools
re-sent after Desk items are resolved. Desk: `emptyRepoNoticeEvents` → `[]` for a bootstrap project and unchanged for an
old project. No stored row contains `token`, `password`, `@` in a URL or a `gh_` prefix. Permissions: a member who is
not the starter gets 404.
Runner (`apps/runner/test/bootstrap-*.test.ts`, local bare origins as in `empty-repo.test.ts`, fake `gh` as in
`repo-create.test.ts`): repository create; run again → same clone, no second `gh repo create`; existing non-empty
foreign repo → `repo_exists_other`; limit refused → `outside_limit`; local with `firstCommit:false` → bare origin with
no commit, run again → same folder. Tools: a fake manager outcome `download_failed` → `download_failed {toolId}`;
`held` → `held, waitingOnDesk`; `env.ensure` reports unchanged with and without the collector. Starter: identify →
done without running create; a failing create → `starter_failed {exitCode}`. Commit: first run pushes one commit with the
trailer; run again → done, same sha; foreign commit → `repo_not_empty`; `empty` starter → one empty commit. Every result
parses with the strict schema and has no free-text field. `STARTER_DEPS_CMD` equals `STACKS` deps for each starter.
Web: `SettingUp` renders waiting/running/failed/done/skipped/not-applicable rows with the words; Try again and Skip call
the right endpoints; Skip is absent on a non-skippable failed step; `PlanView` start goes to `/new/{jobId}`; the Home card
shows while open and not when done; `Home` redirects to the open job's project.
Suites left for the tester: the card's E2E 1 to 4 (clean machine, kill and restart, forced download failure, regression
of the old paths).

## 9. Risks and traps

- **Do not change** `createProject`, `startRun`, `makeInitialCommit`, `repo.initial_commit`, `repo.create`,
  `repo.create_local`, `env.ensure`, `hireAgent`, `hireCrew` or the New project dialog; extract `In` variants and add
  options whose default keeps today's behaviour.
- `bootstrap.step` must **not** be in `AT_MOST_ONCE_COMMANDS`: redelivery is the resume path.
- Do not let `repos.report`/`repo_found` queue `env.ensure` before the commit step (4.3 guard).
- Do not call `addLocalRepoIn` from the job: it queues its own command and raises its own Desk alert.
- Do not store the runner's free-text error or any URL other than the checked https remote (or A10's bare path).
- No model call on the server: the test copy is a plan replay; the BA's spec work runs on the runner as a normal task.
- Never guess a pronoun for the analyst (4.8).
- Create commands download packages: they run in the deps box (B1), never on the user's own account.
- A project key taken between plan and step 1 fails `key_taken`; Try again fails again. The fix is back on the plan;
  this rare case is noted in the card thread, not filed.

## 10. Rare cases (card thread, no backlog items)

The user deletes the GitHub repository mid-job; the computer is removed mid-job (the job stays failed at
`runner_offline`); two computers and the job's computer never returns; the crew's BA is fired before handover (`no_ba`).

## 11. Assumptions about landed dependencies (checked 2026-12-17)

1. **B4 (GWP-240)**: landed with a different shape (2.2). Revised: `specFromPlan` (4.1), start (4.3), web navigation
   (4.7), not-applicable steps for no code and existing code (3.4).
2. **B3 (GWP-241)**: holds as assumed (`hireCrewIn` in the caller's transaction, `HttpError` with `details.slot`).
3. **B1 (GWP-243)**: landed with create *steps* and `commandText`, the id `empty`, `http|process|none` starts, and
   `createStarter` in the deps box with no production caller. Revised: words (4.1), `runPlanForStarter` with a deps
   setup step (4.1), starter executor (4.4).
4. **B2 (GWP-242)**: the manager exists but is reached only through `env.ensure` and reports no percent. Revised: tools
   executor through `ensureEnv` with an outcome collector, payload fields, new codes, np-07 body without percent (4.4,
   4.9).
5. **A9 (GWP-247)**: holds (own gh, default owner and limit inside `RepoCreator`, profile Commit as in
   `resolveCommitIdentity`). The failure codes added to `RepoCreator` are this design's own work (4.4).
6. **A1 (GWP-232)**: holds; the np-06/07/08 words in `docs/design/v2/GW2-02-SCREENS.md` are the ones quoted here.
7. **A10 (GWP-246)**: has landed. Revised: the local branch is built now with `LocalRepoCreator` + `firstCommit:false`
   and `addRepoIn(..., {localWorkstationId})`, not `addLocalRepoIn` (4.3, 4.4).
8. **D2** builds the real Home later and mounts `BootstrapProgressCard`; until then Home is the redirect of 4.7.
9. **B6 (GWP-238)** is built just before this card in the same group: check its merged code for the `existing` plan
   path and fold it into the `repository` step (4.3, 4.4).

## 12. Assumption review (2026-12-17)

Confirmed: 2 (B3), 5 (A9), 6 (A1). Revised: 1 (B4), 3 (B1), 4 (B2), 7 (A10). What changed and why:
- B4's plan has four repository kinds (including no code and existing code), no visibility, `builtWith.chosen` that can
  be a no-code option, `tools {id, install}` and a `{version}`-based start on the user's draft. The job therefore keeps
  B4's start route and request, adds not-applicable steps, and stores `draft_id` uniquely for an idempotent start.
- B1 gives create steps rather than one command, the id `empty`, and leaves dependency installs to the caller; the run
  plan needs a setup step and the starter executor runs `createStarter` in the deps box.
- B2's tool manager is wired into `env.ensure` per tool with free-text reports and no percent; the tools step goes
  through `ensureEnv` with a new outcome collector, and the np-07 body has a no-percent form.
- A10 landed: `addLocalRepoIn` is a full request flow with its own command and Desk alert, and `LocalRepoCreator`
  always commits a README; the job uses `LocalRepoCreator` with a new `firstCommit:false` and `addRepoIn` directly.
