# GWP-60: Import CI checks from a repository's GitHub Actions workflows (design)

Part 2 of 5 of "CI in Guildwise" (parent GWP-46). Builds on GWP-59 (CI checks per repository, `delivery/ci/<slug>.yml`, approved by hash), which merged into `development` as `d312872b` during this design. This design was made against that merged code.

## The question

How should Guildwise turn a repository's `.github/workflows/*.yml` into a CI checks *proposal* for that repository, and do it like this:

- The workflow files are read at the head of the working branch, on a workstation, with the runner's own access to the repository. No credentials reach the server or the browser.
- Nothing is saved until the Owner confirms. A saved import is awaiting approval, like a hand-written definition.
- Nothing that cannot be mapped is dropped silently. Imported steps plus listed steps equal the steps in the workflows.
- The parser sits behind a small interface, so other CI systems can be added later.

## Findings

### What GWP-59 provides (merged)

- `packages/shared/src/delivery/ci.ts` holds `CiDefinitionSchema` (version 1, strict objects):
  - job: `name` (max 60, `^[A-Za-z0-9][A-Za-z0-9 ._()-]*$`), `workdir?` (a folder relative to the repository), `timeoutMin?` (1-360), `services` (only `{kind:'postgres', version:'14'..'18' (default 16), database (default 'test'), urlEnv (default 'DATABASE_URL')}`, at most one Postgres), `secrets` (names only), `steps` (1-50)
  - step: `name` (max 80) and `run` (max 4000)
  - definition: at most 20 jobs
  - also `validateCiDefinition`, `serializeCiDefinition` (fixed key order, so one definition always gives the same bytes), `ciFileHash`, `ciFilePath`, `ciDiff(approved, observed)` (plain-words changes) and `lintCiDefinition`
- **There is no `env` on a job or a step, and no `workdir` on a step.** The card asks for both (requirement 3: keep `working-directory` and the literal job-level `env:`). See decision D3.
- Server, `apps/server/src/delivery/ci-checks.ts`:
  - `saveCiDefinition` checks the definition, serializes it on the server, runs the secret scan and queues the durable `ci.write` command, with optimistic concurrency on `baseSha256`.
  - Status is `awaiting_approval` / `changed` until the org Owner approves that sha256 (`approveCiDefinition`).
  - `editorOrThrow` / `repoOrThrow` / `canEditCi` are module-private.
  - Routes are under `/api/projects/:id/ci-checks[/:repoId]` in `apps/server/src/routes/delivery.ts`.
- Web: `apps/web/src/components/delivery/CiChecksBlock.tsx` (not `components/environments/`).
  - `CiRepoSection` keeps an `editing: CiDefinition | null` state.
  - `CiJobEditor({ initial, saving, onSave, onCancel })` edits a whole definition. **The import review can reuse it, seeded with the proposal.**
  - Queries are in `apps/web/src/api/queries/ci-checks.ts`.
- Help: `apps/web/src/help/articles/phases.md` `## CI checks {#ci-checks}`, `docs/USER-GUIDE.md`, what's-new entry `2026-12-04-ci-checks.md`.
- Capability `CI_CHECKS_CAPABILITY = 'ci-checks:1'`. No release tag contains GWP-59 yet (`git tag --contains d312872b` is empty).

### How the server reads a repository today

- The server holds no clones and no forge tokens.
- `repo.commit.probe` (`apps/server/src/delivery/commit-probe.ts`, runner `apps/runner/src/delivery/commit-probe.ts`) is a live WebSocket frame with one answer, kept in memory only. Nothing is queued or stored. It works like this:
  - The runner finds its clone by `remoteUrlNormalized` (`Runner.findRepo`).
  - It runs `git fetch origin <branch>`, then reads `refs/remotes/origin/<branch>`.
  - It never touches a worktree.
  - It has a capability guard (`DEPLOY_COMMIT_PROBE_CAPABILITY`), handles offline and timeout, shares one frame between equal requests in flight, and handles disconnects (`gateway.ts:151`).
- This is the right model for an interactive "read and propose" call, which must not save anything.
- Which workstations hold a clone of a repository: `workstation_repos(workstation_id, project_repo_id, local_path)` (used by `delivery/submodule-pin.ts`). `project_repos` has `remote_url_normalized` and `working_branch`.
- WebSocket `maxPayload` is 8 MiB (`apps/server/src/app.ts:736`).

### Real inputs (test data)

- **This repository**:
  - `ci.yml`: 5 jobs. Each starts with checkout, pnpm and setup-node `uses:` steps, then `run:` steps. The `server` job has a `postgres:18` and a `mailpit` service, with `AOM_TEST_DB_URL` as a literal postgres URL in job `env`. The `runner` job has a `sudo apt-get` step and a literal step `env`.
  - `codeql.yml`: matrix `language`, only `uses:` steps, `${{ matrix.language }}` in the job name.
  - `dco.yml`: runs only on `pull_request`. Its run step's `env` holds `${{ github.event.* }}` expressions.
- **Guildwise-Cloud** `ci.yml` (hosting repository, the model for the hosting fixture):
  - Steps that write `$GITHUB_OUTPUT`.
  - A step whose `env` reads `${{ steps.core.outputs.sha }}`.
  - `docker run`, `sudo apt-get`, typecheck and tests with Postgres, a mailpit service.
  - Its other workflows (`bump-core.yml`, `core-pin.yml`) run only on `workflow_dispatch` / `schedule`.

These inputs show the cases that matter: tool-setup actions, `$GITHUB_*` files, expressions in `env`, `sudo`, other services, matrix, workflows that are not CI, and a Postgres service whose URL sits in a job `env` literal.

## Options compared

### D1. Where the parser runs: server (shared code) or runner

| | Runner parses, returns the proposal | **Server parses (shared module), runner only reads files** |
|---|---|---|
| Parser fixes | need a runner update on every workstation | server update only |
| Unit tests | either way, in `packages/shared` | `packages/shared` |
| What reaches the server | the proposal | the raw text of the workflow files, in memory only, never stored. Not credentials. |
| Pluggable for other CI systems | the runner must know each system | the runner reads the paths the importer names. A new system is shared code only. |

**Choice: the server parses.** The runner is a dumb, read-only file reader. The raw text is never stored, logged or sent to the browser (only the proposal and the item list are). Secret-looking values are kept out of the proposal (see the mapping rules).

### D2. Where the proposal lives until the Owner confirms

| | Server draft table | **In the response and the browser state** |
|---|---|---|
| "Never saves" | a draft is a save of sorts, and needs clean-up | trivially true: the endpoint writes nothing, emits no event and queues no command |
| Stale drafts | yes | none: import again |
| Reload loses edits | no | yes. This is acceptable: an import is cheap to run again. |

**Choice: no server state.** `POST …/import` returns the proposal. The browser holds it in the editor. Saving uses the existing GWP-59 `PUT` (the normal write path).

### D3. How to keep `working-directory` and literal `env` (not in the GWP-59 schema)

| | Rewrite into the command (`cd … &&`, `export …`) | **Extend the version-1 schema with optional fields** |
|---|---|---|
| Faithful and readable | no: it changes the command text, `env` repeats on every step, diffs get noisy | yes |
| Existing files and hashes | unchanged | unchanged: new fields are optional and left out when empty, so bytes stay the same |
| Runner (GWP-61) | nothing to do | must apply `env` (job, then step) and the step `workdir` |
| Old runners | n/a | `ci.write` / `ci.inspect` validate with the strict schema, so a runner without the new fields would refuse them. No release contains GWP-59 yet, so both land in the same release. |

**Choice: extend the schema.** Add optional `env` on jobs and steps, and optional `workdir` on steps. Keep `version: 1` and `ci-checks:1` **as long as no release tag contains GWP-59**. At build time, check `git tag --contains d312872b`. If a release does contain it, bump to `CI_CHECKS_CAPABILITY = 'ci-checks:2'`, and make `saveCiDefinition` refuse a definition that uses the new fields on a workstation without `ci-checks:2` ("Guildwise on X needs an update for these CI checks").

### D4. Transport: durable command or live frame

A durable `runner_commands` entry (like `ci.write`) would queue and store. **A live frame like `repo.commit.probe`** answers in memory, and an offline workstation gives an immediate, clear message. **Choice: a live frame**, `repo.ci.read` / `repo.ci.read.result`.

## Recommendation and design

### 1. Shared: the importer interface: `packages/shared/src/delivery/ci-import.ts` (new)

```ts
export const CI_IMPORT_SOURCES = ['github-actions'] as const;
export type CiImportSource = (typeof CI_IMPORT_SOURCES)[number];

/** One file the workstation read, path relative to the repository root. */
export interface CiSourceFile { path: string; text: string }

/** What the workstation should read for a source: non-recursive folders filtered by extension, or exact files. */
export interface CiSourceSpec { dirs: Array<{ path: string; extensions: string[] }>; files: string[] }

export type CiImportDecision = 'skipped' | 'needs_decision';
export type CiImportKind =
  | 'uses' | 'reusable_workflow' | 'matrix' | 'secret_ref' | 'vars_ref' | 'expression' | 'github_file'
  | 'github_env' | 'service' | 'service_setting' | 'if' | 'needs' | 'continue_on_error' | 'shell'
  | 'container' | 'runs_on' | 'trigger' | 'sudo' | 'secret_value' | 'timeout' | 'too_long'
  | 'job_limit' | 'step_limit' | 'invalid_step' | 'no_run_steps' | 'parse_error';

export interface CiImportItem {
  decision: CiImportDecision;
  kind: CiImportKind;
  file: string;              // '.github/workflows/ci.yml'
  job: string | null;        // the workflow job id (and its display name in `detail`)
  step: string | null;       // the step name, or 'step 3' when it has none
  stepIndex: number | null;  // 0-based within the workflow job
  detail: string;            // plain words; never a secret value and never raw file text beyond the reference
  /** This item stands for a workflow step that is NOT in the proposal (counts toward listedSteps). */
  countsStep: boolean;
}

export interface CiImportResult {
  source: CiImportSource;
  definition: CiDefinition | null;   // null when no job could be proposed
  items: CiImportItem[];
  files: Array<{ path: string; jobs: number; steps: number; importedSteps: number; triggers: string[]; error?: string }>;
  totals: { workflowSteps: number; importedSteps: number; listedSteps: number };
}

export interface CiImporter {
  source: CiImportSource;
  label: string;                     // 'GitHub Actions'
  sourceSpec: CiSourceSpec;          // GitHub: { dirs: [{ path: '.github/workflows', extensions: ['.yml', '.yaml'] }], files: [] }
  parse(files: CiSourceFile[], opts: { repo: string }): CiImportResult;
}

export const CI_IMPORTERS: Record<CiImportSource, CiImporter> = { 'github-actions': githubActionsImporter };
export function importCi(source: CiImportSource, files: CiSourceFile[], opts: { repo: string }): CiImportResult;
```

`importCi` also does the common work, so every future importer gets it for free:

- It makes job names fit the regex. Each run of characters the regex does not allow becomes one space; spaces are collapsed, the name is trimmed and cut to 60. If that leaves nothing, it falls back to the job id, then to `job N`.
- It makes job names unique, case-insensitively: on a clash it adds ` (<file stem>)`, then ` 2`, ` 3`, and so on.
- It applies the limits: the first 20 jobs and the first 50 steps per job. Everything beyond is listed as `job_limit` / `step_limit`, one item per step, with `countsStep: true`.
- **It checks the invariant `importedSteps + listedSteps === workflowSteps`.** A mismatch is a bug: throw in tests, and in production log it and add an item.
- It runs `validateCiDefinition` on the result. An invalid proposal is a bug: throw in tests, and in production return `definition: null` with an item.

Export both new files from `delivery/index.ts`.

### 2. Shared: the GitHub Actions parser: `packages/shared/src/delivery/ci-import-github.ts` (new)

**Reading a file.**

- Use `parseDocument(text, { uniqueKeys: true, prettyErrors: true })`, then `doc.toJS({ maxAliasCount: 100 })`.
- Keep YAML 1.2 (the package default), so `on:` stays a key and does not become `true`.
- A YAML error, or a top level without a `jobs:` mapping, gives `files[i].error` ("ci.yml line 12, column 3: …" / "not a GitHub Actions workflow: there is no jobs: section") plus one `parse_error` item (`skipped`, `countsStep: false`). Other files still import.
- A file that fails like this adds 0 to `workflowSteps`, because its steps cannot be counted. The review says so plainly.

**Order.** Files in path order, jobs in YAML order. A job with `needs:` is placed after the jobs it needs (a stable topological sort within the file).

**Mapping table.** A *step-level item that blocks* means the step is not imported and the item has `countsStep: true`. A *note* means the step or job is still imported and the item has `countsStep: false`.

| Workflow construct | Proposal | Item |
|---|---|---|
| job | one `CiJob`. Name: `jobs.<id>.name` when it is a literal (after matrix substitution), else the id | — |
| `run:` step | `{ name, run }`. Name: `name:` or `Run <first line of run>` (GitHub's own default), cut to 80 | — |
| step `working-directory` | step `workdir` (`./` removed, `.` means none; the same as the job workdir means none) | expression or `..` → blocking `expression` / `needs_decision` |
| `defaults.run.working-directory` (job, else workflow) | job `workdir` | expression → note, `needs_decision` |
| `env:` at workflow and job level (job wins) | job `env`, literal values only (string, number or boolean, turned into a string) | `${{ secrets.X }}` → note `secret_ref`; `vars.X` → note `vars_ref`; other expression → note `expression`; `findSecret(value)` hit → note `secret_value` (the value is never shown). All of these are `needs_decision`, and the variable is left out. |
| step `env:` | step `env`, literal values only | any expression or secret-looking value → **blocking** (the step depends on a value Guildwise cannot give it) |
| `${{ matrix.k }}` in name, run, env or workdir | replaced with the first combination's value | one `matrix` note (`needs_decision`) **per combination that is not proposed**, e.g. "language: javascript-typescript is not proposed" |
| `${{ env.NAME }}` in `run` | rewritten to `${NAME}` when NAME is a kept variable | otherwise blocking `expression` |
| any other `${{ … }}` in `run` (`secrets`, `vars`, `github`, `steps`, `needs`, `inputs`, `runner`, `hashFiles(…)`, …) | — | blocking `secret_ref` / `vars_ref` / `expression`, `needs_decision`. The detail names the reference (`secrets.NPM_TOKEN`), never a value. |
| `run` writes `$GITHUB_OUTPUT`, `$GITHUB_ENV`, `$GITHUB_PATH`, `$GITHUB_STEP_SUMMARY` or `$GITHUB_STATE` | — | blocking `github_file`, `needs_decision` ("writes to $GITHUB_OUTPUT, which only GitHub Actions provides") |
| `run` reads another `$GITHUB_*` / `$RUNNER_*` | step kept | note `github_env`, `needs_decision` |
| `run` uses `sudo` (`\bsudo\s`) | — | blocking `sudo`, `needs_decision` ("the sandbox has no root: provide the tool through the workstation's toolchains") |
| `findSecret(run)` hit | — | blocking `secret_value`, `needs_decision` (no text shown) |
| `run` over 4000 characters | — | blocking `too_long`, `needs_decision` |
| effective `shell` (step, else job default, else workflow default) not `bash` or `sh` | — | blocking `shell`, `needs_decision` |
| `uses:` step | — | blocking `uses`. **`skipped`** for checkout and tool setup (`actions/checkout`, `actions/setup-*`, `pnpm/action-setup`, `oven-sh/setup-bun`, `actions/cache`, `astral-sh/setup-uv`; detail: "Guildwise checks out the commit itself" / "the sandbox uses the workstation's toolchains: check the version matches"). **`needs_decision`** for every other action, local action (`./…`) or `docker://`. One small table `SKIPPABLE_ACTIONS` (prefix → reason). |
| job-level `uses:` (reusable workflow) | no job | `reusable_workflow`, `needs_decision` (it has no steps of its own, so nothing to count) |
| step with both `uses` and `run`, or neither | — | blocking `invalid_step`, `skipped` |
| `services:` with a Postgres image (`(docker.io/)?(library/)?postgres[:tag][@digest]`) | `{ kind:'postgres', version, database, urlEnv }`. Version: the tag's major if 14-18, `latest` or no tag → `18`, otherwise the nearest supported version. Database: `POSTGRES_DB`, else `POSTGRES_USER`, else `postgres` (the image's own default), if it matches the GWP-59 regex. Otherwise `test`. urlEnv: see the next row. | `service_setting` notes, `skipped`: user, password, ports and health options ("the test Postgres has its own user, password and port; your tests get its URL in <urlEnv>"). A guessed version gives a note, `needs_decision`. |
| job/workflow `env` with a literal `postgres(ql)://…@(localhost\|127.0.0.1\|<service id>)…` | urlEnv = that variable's name. The variable is **removed** from `env` (the runner supplies it). | note `service_setting`, `skipped` ("AOM_TEST_DB_URL is given by the test Postgres") |
| no such variable | urlEnv `DATABASE_URL` (the GWP-59 default) | note `service`, `needs_decision` ("check the variable your tests read") |
| a second Postgres, or any other service image (mailpit, redis, …) | — | note `service`, `needs_decision` (job level, `step: null`) |
| `strategy.matrix` | first combination substituted | one `matrix` note per other combination. A matrix given as an expression (`fromJSON`) → note `needs_decision`, and steps that use `matrix.*` become blocking `expression`. Combination expansion: the product of the list keys, minus `exclude`, then `include` (extend the combinations it matches, else append a new one), capped at 256. |
| job `if:` | job kept | note `if`, `needs_decision` ("runs in GitHub only when <cond>; Guildwise always runs it") |
| step `if:` | step kept | note `if`, `needs_decision` |
| `needs:` | the job is ordered after what it needs | note `needs`, `needs_decision` ("runs after X in GitHub; proposed after it") |
| `continue-on-error` (job or step) | kept | note `continue_on_error`, `needs_decision` ("a failing step fails the job in Guildwise") |
| job `timeout-minutes` | `timeoutMin`, clamped to 1-360 | an expression, or a value that had to be clamped → note `timeout`. A step's own `timeout-minutes` → note `timeout`, `skipped`. |
| `container:` | job kept | note `container`, `needs_decision` |
| `runs-on` with windows, macos or an expression | job kept | note `runs_on`, `needs_decision` ("Guildwise runs checks in a Linux sandbox") |
| workflow `on:` without `push`, `pull_request`, `pull_request_target` or `merge_group` | its jobs are still proposed | file-level note `trigger`, `needs_decision` ("runs in GitHub only on schedule, workflow_dispatch: remove its jobs if they are not CI") |
| job with no importable step left | no job | note `no_run_steps`, `skipped` (its steps are already listed one by one) |
| `permissions`, `concurrency`, `outputs`, `environment`, step `id`, `with:` of a skipped action, `runs-on: ubuntu-*` | not used | not listed. Explained once in the help text: they configure GitHub, not the commands. |

`files[].triggers` holds the plain names of the `on:` keys, shown in the review.

### 3. Shared: schema extension in `packages/shared/src/delivery/ci.ts` (D3)

```ts
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const RESERVED_ENV = new Set(['PATH', 'HOME', 'PWD', 'SHELL', 'USER', 'TMPDIR']);
const CiEnvSchema = z.record(z.string().regex(ENV_NAME, 'a variable name is letters, digits and _'), z.string().max(2000))
  .refine((e) => Object.keys(e).length <= 40, 'at most 40 variables');
// step: + workdir: RepoRelPath.optional(), env: CiEnvSchema.optional()
// job:  + env: CiEnvSchema.optional()
```

- `validateCiDefinition` also refuses:
  - a reserved name
  - a variable named like one of the job's `secrets`
  - a variable named like a Postgres `urlEnv` of the job
- `serializeCiDefinition` writes `env` with **sorted keys**, and only when it is not empty. The step key order is `name, workdir?, env?, run`.
- `ciDiff` adds:
  - "Job X: variable FOO set / changed / removed" (names only, never values)
  - "Job X: step N folder changed to …"
  - "Job X: step N variables changed"
- Existing files stay byte-for-byte the same, so approved hashes stay valid.
- `CiJobEditor` gets a "Variables" field per job, and per step an optional "Folder" and "Variables". Variables are edited as `NAME=value` lines and parsed on save. The read-only view in `CiRepoSection` shows them.

### 4. Wire protocol: `packages/shared/src/protocol/runner.ts` and `delivery/protocol.ts`

```ts
export const CI_IMPORT_CAPABILITY = 'ci-import:1';          // delivery/protocol.ts

export const RepoCiReadSchema = msg('repo.ci.read', {
  requestId: z.uuid(),
  remoteUrlNormalized: z.string().max(500),
  branch: z.string().max(250),
  dirs: z.array(z.object({ path: RepoRelPath, extensions: z.array(z.string().regex(/^\.[a-z0-9]{1,10}$/)).max(5) })).max(5),
  files: z.array(RepoRelPath).max(10),
  deadlineMs: z.number().int().positive(),
});
export const RepoCiReadResultSchema = msg('repo.ci.read.result', {
  requestId: z.uuid(),
  ok: z.boolean(),
  sha: z.string().regex(/^[0-9a-f]{40,64}$/).optional(),
  files: z.array(z.object({ path: z.string().max(300), text: z.string().max(262_144) })).max(40).optional(),
  skipped: z.array(z.object({ path: z.string().max(300), reason: z.enum(['symlink', 'too_large', 'binary', 'limit']) })).max(100).optional(),
  error: z.enum(['no_clone', 'no_branch', 'fetch_failed', 'timeout']).optional(),
  message: z.string().max(500).optional(),
});
```

Register both in the server-to-runner and runner-to-server unions, next to `RepoCommitProbe*`.

### 5. Runner: `apps/runner/src/git/ci-sources.ts` (new) plus wiring

`readCiSources(deps: { findRepo }, msg)`. Read-only: it never checks out, never writes a worktree, and never runs a hook, a filter or file content.

1. `findRepo(remoteUrlNormalized)`. If there is no clone → `no_clone`. Check the branch with the same `SAFE_BRANCH` regex as `commit-probe.ts` (move it to a shared helper, or import it).
2. Run `git fetch origin <branch>` with a timeout taken from `deadlineMs`. On failure → `fetch_failed`, with the first line masked by `maskText`. This only updates the remote-tracking ref, exactly like `repo.commit.probe`.
3. Run `git rev-parse --verify --quiet refs/remotes/origin/<branch>^{commit}`. If it fails → `no_branch`.
4. For each dir: run `git ls-tree -z <sha> -- <dir>/` (not recursive).
   - Keep blobs with mode `100644` or `100755` whose name ends with one of the extensions.
   - A symlink (`120000`) or anything else → `skipped`.
   - A missing folder gives an empty list, **not an error**.
   - Do the same for the exact `files` entries.
5. For each blob, check its size with `git cat-file -s <oid>`. A blob over 256 KiB → `too_large`. Then read it with `git cat-file blob <oid>`: no filters and no textconv. Text that is not valid UTF-8, or contains NUL → `binary`. Stop at 40 files or 2 MiB in total; the rest are `limit`.
6. Answer `{ ok: true, sha, files, skipped }`.

Use the existing `git()` wrapper, which keeps its guards. In `runner.ts`, add `case 'repo.ci.read'` next to `repo.commit.probe` (around line 3216), and announce `CI_IMPORT_CAPABILITY` in hello (around line 2513).

### 6. Server: `apps/server/src/delivery/ci-import.ts` (new)

- **`CiSourceReadHub`**, a copy of the `CommitProbeHub` pattern:
  - A pending map, plus sharing one frame between equal requests (key: workstation, remote, branch).
  - A 30 s timeout.
  - `onResult` ignores answers that are late or from another connection.
  - `onDisconnect`.
  - Register it as `ctx.services.ciSourceRead` (`context.ts`, `app.ts` near line 678). Call `onDisconnect` from `gateway.ts:151`.
  - Route `repo.ci.read.result` to `onResult` in the runner gateway, next to the probe result.
- **`importCiProposal(ctx, user, projectId, repoId, source)`**:
  1. `editorOrThrow` and `repoOrThrow`. Export both from `ci-checks.ts`: import has the same permission as editing.
  2. Load `remote_url_normalized` and `working_branch` (fall back to the project's working branch). No branch → 409 `no_branch`.
  3. Pick a workstation: `workstation_repos ⋈ workstations` for this `project_repo_id`, `status='active'`, ordered by `connected DESC, last_seen_at DESC`. Prefer one that is connected and has `ci-import:1`.
     - Nobody holds a clone → 409 `no_clone` "no computer of the project has a copy of <repo>".
     - Only older runners → 409 `runner_outdated` "Guildwise on <name> needs an update to import CI".
     - Offline → 409 `workstation_offline`. Timeout → 409 `timeout`.
  4. `hub.read(...)` with the importer's `sourceSpec`.
  5. No files → `status: 'no_workflows'`, message "No GitHub Actions workflows found in .github/workflows of <repo> on <branch> (<short sha>)." This is **200, not an error**.
  6. Otherwise `importCi(...)`.
  7. Load the current `ci_definitions` row for `ciFilePath(repo.name)`:
     - `existing = { sha256: observed_sha256, definition, status }` when present
     - `changes = ciDiff(existing.definition, proposal)`
- **It writes nothing**: no event, no command, no row, no log of the file text.
- **Route** in `routes/delivery.ts`: `POST /api/projects/:id/ci-checks/:repoId/import`, body `CiImportRequestSchema = { source: z.enum(CI_IMPORT_SOURCES) }`, answering `200 CiImportProposalDto`.

**DTO** in `packages/shared/src/api/delivery.ts`:

```ts
export interface CiImportProposalDto {
  source: CiImportSource; sourceLabel: string;
  repoId: string; repoName: string; branch: string; commit: { sha: string; shortSha: string };
  status: 'proposal' | 'no_workflows' | 'unreadable';   // unreadable: files found, none parsed
  message: string | null;
  definition: CiDefinition | null;
  items: CiImportItem[];
  files: CiImportResult['files'];
  skippedFiles: Array<{ path: string; reason: string }>;
  totals: CiImportResult['totals'];
  existing: { sha256: string; definition: CiDefinition | null; status: CiStatus } | null;
  changes: string[];
}
```

**Save** keeps the existing `PUT /ci-checks/:repoId`. Two small additions:

- `SaveCiDefinitionRequestSchema` gets an optional `importedFrom: { source, commit }`.
- `sendCiWrite` then uses the commit message "CI checks for <repo> imported from GitHub Actions (<short>)". The `CiDefinitionSaveRequested` event gets an optional `importedFrom`.

Approval is untouched: the new sha256 is not the approved one, so the status is `awaiting_approval` (new) or `changed` (it replaced an approved one). `baseSha256` is the `existing.sha256` captured at import time. If the vault changed in between, the answer is 409 `ci_changed`, and the UI says "the CI checks changed since you imported: import again".

### 7. Web

- `apps/web/src/api/queries/ci-checks.ts`:
  - `useImportCi(projectId)`, a mutation that POSTs the import and **does not** invalidate the CI checks query.
  - `useSaveCiDefinition` passes `importedFrom` through.
- `CiChecksBlock.tsx` / `CiRepoSection`:
  - The button **Import from GitHub Actions** (`data-testid="ci-import"`) shows when `canEdit && repo.repoId`, also in the empty state.
  - Clicking it opens the review: `const [importing, setImporting] = useState<CiImportProposalDto | null>(null)`.
- New `apps/web/src/components/delivery/CiImportReview.tsx`:
  - **Header:** "From GitHub Actions: <branch> at <shortSha>", plus a counts line: "N steps imported, M listed below, of T steps in K workflow files" (`data-testid="ci-import-counts"`).
  - **File problems:** a danger Callout for each `files[].error` and each skipped file.
  - **`no_workflows`:** an *info* Callout with the message, and Close. This is not the danger tone.
  - **Skipped and needs your decision** list (`data-testid="ci-import-item"`, `data-decision`):
    - Grouped as "Needs your decision" first, then "Skipped".
    - Each row shows file → job → step, plus the detail.
    - Each row has a tag: "not imported" when `countsStep`, "imported, check it" otherwise.
  - **Over an existing definition:**
    - A "What changes" list (`changes`).
    - A required checkbox: "Replace the current CI checks of <repo> (they will need the Owner's approval again)".
    - The editor's save stays disabled until it is ticked.
  - **Editor:** `CiJobEditor` with `initial = proposal.definition` (when null, start with one empty job and a hint). Save → `save.mutate({ repoId, definition, baseSha256: existing?.sha256 ?? null, importedFrom })`, then close. The section then shows "Saving to the project vault…" and then "Awaiting approval" (GWP-59).
  - **Cancel** discards the proposal. Nothing was stored.
- Help:
  - In `apps/web/src/help/articles/phases.md`, add a section `### Importing from GitHub Actions {#ci-import}` under `## CI checks`. It covers what is read (the working-branch head, `.github/workflows/*.yml`/`.yaml`, on a computer with a copy, read-only) and how each construct maps. It also explains "Skipped" against "Needs your decision" (with the common cases: checkout and setup actions, other actions, secrets/vars, expressions and `$GITHUB_OUTPUT`, `sudo`, matrix, other services, `if`/`needs`, triggers), what is ignored, and that saving needs the Owner's approval.
  - Add one line to the page help in `page-help-content.ts`.
  - Add one sentence in `docs/USER-GUIDE.md`.
  - Add a what's-new entry.

### Files to change (summary)

| Area | File | Change |
|---|---|---|
| shared | `src/delivery/ci-import.ts` (new) | interface, registry, common finishing work, invariant |
| shared | `src/delivery/ci-import-github.ts` (new) | GitHub Actions parser |
| shared | `src/delivery/ci.ts` | job and step `env`, step `workdir`, validation, serializer, diff |
| shared | `src/delivery/protocol.ts`, `src/protocol/runner.ts`, `src/api/delivery.ts`, `src/events/delivery.ts`, `src/delivery/index.ts` | capability, frames, DTO and request, optional `importedFrom` |
| runner | `src/git/ci-sources.ts` (new), `src/runner.ts` | reader, dispatch, capability |
| server | `src/delivery/ci-import.ts` (new), `src/delivery/ci-checks.ts`, `src/routes/delivery.ts`, `src/context.ts`, `src/app.ts`, `src/runner-gateway/gateway.ts` (+ handler) | hub, proposal, route, export helpers, `importedFrom` commit message |
| web | `components/delivery/CiImportReview.tsx` (new), `CiChecksBlock.tsx`, `api/queries/ci-checks.ts` | action, review, diff and confirmation, env/workdir editing |
| docs | `help/articles/phases.md`, `help/page-help-content.ts`, `docs/USER-GUIDE.md`, `whats-new/entries/<date>-ci-import.md` | help |

## Acceptance criteria → design

| Criterion | Where it holds | Test |
|---|---|---|
| Run steps plus a Postgres service → one job per workflow job, same ordered steps, a test Postgres | parser mapping table; `importCi` | shared: this repo's `ci.yml` (`server` job gets `postgres 18`, `database aom_test`, `urlEnv AOM_TEST_DB_URL`, steps in order); the hosting fixture |
| Every `uses`, matrix entry, secret/vars reference and unmapped service is listed with file, job and step; listed + imported = workflow steps | `CiImportItem`; the invariant in `importCi` | shared: an invariant check in **every** fixture test; codeql (3 `uses`, 1 matrix entry, no job); dco (blocking `expression`); fixtures with secrets and vars |
| Not saved until confirmed; once saved it is awaiting approval | the endpoint writes nothing; save = the GWP-59 `PUT` | server: import → no `runner_commands`, no events, no `ci_definitions` change; then save → status `awaiting_approval`, `approved_sha256` unchanged |
| Existing definition → diff and confirmation before replacing | `existing` plus `changes` in the DTO; the checkbox; `baseSha256` | web: review shows "What changes", save disabled until ticked; server: a stale `baseSha256` → 409 |
| No `.github/workflows` → clear message, not an error | runner: a missing folder is an empty list; server: `no_workflows` with 200 | runner reader test on a temp git repo; server and web tests |
| Help text | `phases.md#ci-import` | help article link test, if the project has one |

**Test plan for the builder.**

- **Unit tests, shared** (`packages/shared/test/ci-import-github.test.ts`, fixtures in `packages/shared/test/fixtures/ci-import/`):
  - Copies of this repository's `ci.yml`, `codeql.yml` and `dco.yml`.
  - A hosting fixture modelled on Guildwise-Cloud: lint, typecheck, tests with a Postgres service and a URL in a job `env` literal, mailpit, a `$GITHUB_OUTPUT` step, `sudo`, and an image build through `docker/build-push-action`.
  - Small cases: `defaults.run` (job and workflow), step `working-directory`, a matrix with include/exclude, `secrets.*` / `vars.*` in `run`, job `env` and step `env`, a step and a job `if:`, `needs:` ordering, a non-bash shell, two files with the same job name, a reusable workflow, more than 20 jobs and more than 50 steps, malformed YAML (the message carries the line), a file without `jobs:`, a `findSecret` hit, and `postgres:latest` / `postgres:13`.
  - Every test checks the invariant and that `validateCiDefinition(definition).ok` holds.
- **Unit tests, shared** for `ci.ts`: `env`/`workdir` round-trip through the serializer with stable bytes (sorted keys); a GWP-59 file without the new fields gives byte-identical output; reserved and clashing names are refused; `ciDiff` lines.
- **Runner:** `ci-sources.test.ts` on a temp repository with an origin (as `commit-probe` tests do): files read at `origin/<branch>` and not at the working tree, missing folder, symlink, too large, non-UTF-8, unsafe branch, no clone.
- **Server:** `ci-import.test.ts` with a fake runner connection: proposal returned, nothing written, offline, outdated, timeout, no clone, `no_workflows`, editor-only permission (403), then save → `awaiting_approval`.
- **Web:** `ci-import-review.test.tsx`: the skipped list, the counts, the diff and confirmation checkbox, the no-workflows message.
- **E2E (for the tester, `e2e/**`):** import on a test repository, confirm, see "Awaiting approval". The builder does not edit E2E.

## Risks

- **Schema extension crosses into GWP-61 (D3).** The runner that runs CI must apply job `env`, then step `env` (the step wins), and the step `workdir` (relative to the repository, overriding the job's). It must also run each step with `bash -eo pipefail`, like GitHub's default, or imported multi-line scripts behave differently. **The GWP-61 design must pick this up.** The group's builder works GWP-61 after this card.
- **Release between GWP-59 and GWP-60.** See D3: check `git tag --contains d312872b` and bump the capability if a release contains it.
- **Raw workflow text on the server.** It is held in memory for one request, and never stored or logged (do not put `files` in a log line). Only the proposal and items go to the browser. Values that look like secrets are left out by `findSecret`, and the save path scans again (GWP-59).
- **`git fetch` on import** updates the remote-tracking ref on the workstation. This is the same accepted behaviour as `repo.commit.probe`, and nothing else is written.
- **Parser scope creep.** GitHub Actions has a large surface. Everything not in the mapping table must still produce an item, or be among the GitHub-only settings the help text names. Keep `SKIPPABLE_ACTIONS` short. The default for an unknown action is `needs_decision`.
- **Size.** About 900-1200 changed lines across shared, runner, server and web, plus fixtures. Recorded as large.

## Assumptions about unlanded dependencies

GWP-59 landed during this design (`d312872b`), and the design was checked against its merged code: `ci.ts`, `ci-checks.ts`, the routes, `CiChecksBlock.tsx` and the help article. One assumption remains:

- No release tag contains GWP-59 when this card is built, so the new optional fields can join schema version 1 / `ci-checks:1`. If that is wrong, bump to `ci-checks:2` and gate saves that use the new fields (D3).
