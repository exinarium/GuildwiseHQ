# GWP-62 — CI in Guildwise 4/5: automatic mode (the `checksPassed: 'ci'` gate, hold and resume)

Design for the build. First written on `development` at `d312872b` (CI checks merged, CI runs not landed yet). Revised on
`de58a9bc`, after CI runs (3/5) landed: section 9 checks each assumption against the landed code, and the places that
change are marked **(revised)**.

## 1. The question

Make the gate requirement `checksPassed: 'ci'` real:

- Before a gated deploy, run CI (the CI runs runner) for every covered repository going into the deploy, each on its exact
  commit. That includes the submodule repositories at the commits the deploy commit pins.
- Hold the deploy while CI runs. Block it (one Desk item per failing streak, a "Blocked: CI failing" card) while CI fails.
- Resume by itself once every covered repository passes.
- Environments without `ci` must not change at all.

## 2. Findings (what is there today)

| Area | File | What it does now |
|---|---|---|
| Gate model | `packages/shared/src/delivery/gate.ts` | `GateFacts.checks` holds one result per kind (`regression`/`e2e`/`ci`), with one commit each. `evaluateGate` fails `ci` closed with the text "CI results are not collected yet, so this cannot hold" (l.180-184). `describeRequire` says "ci checks passed for this commit". |
| Gate text | `gate-text.ts` `describeGateRequire` | "CI checks passed for this version". |
| Lint | `recipe.ts` `lintRecipe` l.320-327 | Always warns `ci_unsatisfiable` for an inline `ci` requirement. It runs on the runner (`apps/runner/src/delivery/bundle.ts:278`) and on the server (`apps/server/src/delivery/recipes.ts` `serverLint`). The result is stored with the observed recipe, so it goes stale when CI approvals change later. |
| Facts | `apps/server/src/delivery/gate.ts` `collectGateFacts` | Reads only from the database. Callers: `evaluateEnvGate` ← `requestDeployRunNow` (runs.ts:876), `buildStatus` (environments.ts:867), `docs-prep-auto.ts` (l.88, l.113, release readiness). |
| Deploy request | `runs.ts` `requestDeployRunNow` | Per target: workstation → commit (`resolveDeployCommit`, or the trusted/explicit commit) → `evaluateEnvGate` → **refused** `gate_unsatisfied` when it does not hold. Nothing is held and nothing retries. Open runs: `requested/waiting_release/queued/running`. A `waiting_release` run with the same hash and commit is reused. |
| Release queue | `runs.ts` `releaseFromQueue` | Calls `requestDeployRun` again with the run's commit as a trusted `commitSource`. The gate is evaluated again at release. |
| Merge hook | `runner-gateway/gateway.ts:421-433` (`CardFinalized`) → `triggers.ts` `queueMergeTrigger` → `deliveryPass` (dispatcher pass) | `after_merge` environments get a deploy request after a 2 min debounce. A merge into another repository X goes through `requestSubmodulePin` (`repo.bump_submodule`), and the pin result handler then deploys the hosting commit it answers with (`submodule-pin.ts` `applySubmodulePinResult`). |
| Pinned submodule commit | none on the server | The server cannot read git. The workstation answers `repo.commit.probe` (`apps/runner/src/delivery/commit-probe.ts`): a live frame, in memory, no queue. `apps/runner/src/git/submodule-pin.ts` `readSubmodules(worktree, originUrl, { at })` already reads `.gitmodules` at a commit and normalizes the URLs. |
| CI definitions | `apps/server/src/delivery/ci-checks.ts` | `approvedCiDefinitions(db, projectId)` gives `{ repoId, repoName, path, sha256, definition }` for approved files. Table `ci_definitions` (status `none/awaiting_approval/approved/changed/removed`). Approval appends `CiDefinitionApproved`. |
| CI runs **(revised)** | `apps/server/src/delivery/ci-runs.ts`, table `ci_runs` (migration 3031) | Landed. `requestCiRun`, `requestCiRuns`, `latestCiResult`, the no-op hook `onCiRunFinished`, `runCiNow` ("Run CI now" / "Run again" on the Environments page). Details and the differences from the first design are in section 9. |
| Desk notices | `notices.ts` | `raiseDeskNotice` does nothing while an item with the same `subjectKey` is open. `closeDeskNotice` resolves it as `acknowledged`, with no note. There is **no event to change the title/body/data of an open item**. Only `DeskItemRepeated` (a counter) and `DeskItemAnnotated` (BA note) exist. `DeskItemResolved` has a `note`. |
| Env card | `environments.ts` `buildStatus`, `EnvironmentStatusDto` | `blocked` state with "Waiting for: …" only for a `waiting_release` run. |
| UAT | recipe | Nothing in the code is called "UAT". It is the environment with role `test` (setup templates: `after_merge`, `releasedBy: auto`, gate `none`). In GWP's own recipe it is `test-site`. |
| Wizard traps | `apps/web/src/components/environments/answers.ts` | `live = env.gate !== 'none' \|\| role==='live'` and `requireTestFirst = gate.requires.length > 0`. A test environment whose gate holds only `ci` would be read as "live, require test first", and the next save would rewrite or drop the gate. `RulesSection.tsx` hides the rules of `test` environments. |

## 3. Options compared

### 3.1 How a held deploy is represented

| Option | For | Against |
|---|---|---|
| **A. A `deploy_runs` row in a new status `waiting_ci`** (recommended) | One open run per env/target already exists (`deploy_runs_one_open`). So a newer request replaces the held one (= "a later merge re-runs on new commits"). Cancel, history, the audit trail and the card reuse what is there. Resume = the existing "reuse a waiting run with the same hash+commit". | A migration (status CHECK + partial unique index). Every place that lists open statuses must add `waiting_ci` (about 8 places, listed in §5). |
| B. A separate `ci_deploy_holds` table | Leaves `deploy_runs` alone. | It duplicates the open-run, replace, cancel and audit logic. Two sources of truth for "what is about to deploy". |
| C. Refuse as today and re-request on every CI result | No new state. | Nothing records what was asked for (the commit, the requester), so the constraint "resume must not deploy a commit other than the one that passed" cannot be checked. There is nothing to show on the card. |

### 3.2 Reading the commit a submodule pins

| Option | For | Against |
|---|---|---|
| **A. Extend `repo.commit.probe` with `submodules: true`** (capability `deploy-commit-probe:2`), cached per (repo, commit) in a table (recommended) | It is the same live frame the deploy already uses to read the commit, on the same workstation. Commits are immutable, so the cache never goes stale. The gate facts (database only) can then read it in all three callers. | Small protocol and runner change. Older runners give "update the runner" (fail closed). |
| B. Take the pins from the hosting repository's CI run | No new frame. | It serializes the work (the submodule CI can only start after the hosting CI checked out). It does not work when the hosting repository is not covered. The landed `CiRunResult` does not report pins either. |
| C. Read the pin from `repo.bump_submodule` results | Already there for `after_merge` merges into X. | It only covers that one path, not on-request deploys, explicit commits or the release queue. |

### 3.3 "UAT requires `ci` by default when CI checks are approved"

| Option | For | Against |
|---|---|---|
| **A. Explicit in the recipe** (recommended): the wizard defaults a new `test` environment's gate to `ci` when the project has approved CI checks. Once the Owner approves CI checks, an existing `test` environment without `ci` shows a one-click offer, "Wait for CI before <Test site> updates". It goes through the normal save, preview and publish flow, and the Owner approves the recipe. In the environment dialog it is a checkbox, so it can be changed "like any other gate". | The approved recipe stays the one place a gate lives (section 9.3 of the front-door design: the Owner's approval of the recipe hash is his decision). No recipe schema change, so older runners keep parsing. | An existing project needs one click and a recipe approval after its first CI approval. |
| B. Implicit: the effective gate of a `test` environment adds `ci` while CI checks are approved (like org bindings, which only add) | Zero clicks. | The gate shown is not the gate approved. Opting out needs a new recipe field, which older runners may reject. "Shown and changeable like any other gate" is only half true. |

## 4. Recommendation

Use 3.1 A, 3.2 A and 3.3 A. The data flow:

```
deploy request (trigger / owner / release queue / CI resume)
  └ requestDeployRunNow, per target
      commit resolved (unchanged)
      if a gate requires ci (and not trial, not rollback):
          ensureCiCommitSet(): probe v2 → commit_submodule_pins cache   (live, once per request)
      evaluateEnvGate → collectGateFacts adds facts.ci (DB: pins cache + ci_definitions + latestCiResult)
      verdict.ci.state ∈ passed | pending | failing | unavailable
        passed            → deploy as today (CI evidence in DeployGateSatisfied)
        pending|failing,
          and every other requirement holds → HOLD: run status waiting_ci (+ snapshot), request missing CI runs
                                              (none, or error: once per new request), failing → upsert Desk item
        otherwise         → refused gate_unsatisfied as today (the text includes the CI lines)
CI run finished (onCiRunFinished) / CI definition approved / every dispatch pass
  └ reconcileCiHolds(project): for each waiting_ci run, re-evaluate from the DB
        passed  → requestDeployRun(same commit, trusted, original requester) → reuses the run → deploys / waits for release
        failing → update snapshot + Desk item
        pending → request runs that have no result at all (never an error again: no retry loop)
     per env: no failing hold left and the last verdict passed → close Desk item "CI passes again"
merge (CardFinalized)
  └ after_merge envs: the existing trigger → new request → replaces the held run (new commits; unchanged repos reuse results)
  └ on-request envs holding a working-branch tip: trigger 'ci_recheck' (same debounce) → re-request the new tip
```

## 5. Design (files and changes)

### 5.1 Shared (`packages/shared`)

**`src/delivery/gate.ts`** **(revised: the result states follow the landed `ci_runs.status`)**

```ts
/** ci_runs.status, plus the two cases where no run can exist. */
export type CiResultState = 'running' | 'passed' | 'failed' | 'error';
export interface CiGateRepo {
  repoId: string | null;
  repoName: string;
  /** Full sha. */
  commit: string;
  role: 'deploy' | 'submodule';
  /** The repository has CI checks (approved, or a change waiting for approval). False: not checked. */
  covered: boolean;
  /** A change to the CI checks waits for the Owner's approval: nothing can run until it is approved. */
  awaitingApproval?: boolean;
  /** The approved definition hash the result must match. */
  definitionSha: string | null;
  /** The newest CI run for (repo, commit, definitionSha); null: none yet. */
  result: { runId: string; state: CiResultState; finishedAt: Date | null } | null;
  /** A request that could not start a run (no CI workstation): the plain message. Not stored in ci_runs. */
  refused?: string;
}
export interface CiGateFacts {
  /** False: the repositories going into the deploy are not known (pins not read). */
  known: boolean;
  reason?: string | undefined;
  repos: CiGateRepo[];
}
// GateFacts gains:
ci?: CiGateFacts | undefined;   // absent ⇒ nothing collected (callers that do not ask): ci fails closed

export interface CiVerdict {
  state: 'passed' | 'pending' | 'failing' | 'unavailable';
  failing: CiGateRepo[]; pending: CiGateRepo[]; passed: CiGateRepo[]; notChecked: CiGateRepo[];
  /** The lines this added to `missing` (so callers can tell CI-only blocks). */
  missing: string[];
}
// GateVerdict gains: ci?: CiVerdict
```

In `evaluateGate`, the `checksPassed` branch for `'ci'`:

- `!facts.ci` or `!facts.ci.known`: missing `"CI checks passed for every repository in this version (<reason or 'the repositories in this version are not read yet'>)"`. State `unavailable`.
- No `covered` repository: missing `"… (no repository has approved CI checks)"`. State `unavailable`.
- For each covered repository with `result?.state !== 'passed'`, one missing line per repository:
  - Failing (`failed` or `error`, or `refused` set): `"CI fails in <repo> on <short>"` (`error`/`refused`: `"CI could not run in <repo> on <short>: <reason>"`, also failing).
  - Pending (`running`, no result yet, or `awaitingApproval`): `"CI has not passed yet in <repo> on <short> (running|not run yet|the CI checks wait for the Owner's approval)"`.
- When all covered repositories pass: one evidence entry per covered repository `{ requirement: label, ref: runId, detail: '<repo> passed on <short>' }`, plus `{ ref: null, detail: '<repo> on <short>: not checked (no CI checks)' }` for each uncovered one.
- State: `failing` if any is failing, else `pending` if any is pending, else `passed`.
- Exact commit only: compare full shas (`commit === commit`), not the prefix `sameCommit`. The server always fills full shas (use `FULL_SHA` from `ci-run.ts`).
- Remove the old "CI results are not collected yet" text. `facts.checks.ci` is no longer read. Keep the key in the type for compatibility, or drop it and fix `gate.test.ts`.

`describeRequire` for `ci` becomes `"CI checks passed for every repository in this version"`.

**`src/delivery/gate-text.ts`**: `'CI checks'` → `"CI checks passed for every repository in this version"` (add the test case in `gate-text.test.ts`).

**`src/delivery/recipe.ts`**

- `LintInput.ciCoveredRepos?: string[]`. When it is `undefined` (the runner-side lint), emit **no** CI item.
- When it is defined and empty, and an inline gate requires `ci`: warn `ci_unsatisfiable`, with the message `"<env>: the gate waits for CI checks, but no repository of this project has approved CI checks: it cannot be released until one has"`.
- When it is non-empty: no item.
- Export `ciGateLint(recipe, ciCoveredRepos): LintItem[]` so the server can recompute it at read time.

**`src/delivery/setup-templates.ts`**: `testCopyDefaults({ ciCovered }: { ciCovered: boolean })` returns the gate `{ requires: [{ checksPassed: 'ci', sameCommit: true }] }` when `ciCovered`, else `'none'`. Keep `TEST_COPY_DEFAULTS` as the `ciCovered: false` value for existing callers.

**`src/delivery/protocol.ts` and `src/protocol/runner.ts`**

- `DEPLOY_COMMIT_PROBE_SUBMODULES_CAPABILITY = 'deploy-commit-probe:2'`. The runner announces both `:1` and `:2`.
- `RepoCommitProbeSchema` gains `submodules: z.boolean().optional()`.
- The result gains `submodules: z.array(z.object({ path: z.string().max(500), remoteUrlNormalized: z.string().max(500), commit: z.string().regex(/^[0-9a-f]{40,64}$/) })).max(50).optional()`.

**`src/delivery/environments.ts`**

- `EnvironmentStatusDto.ci` (optional), with `state: 'pending' | 'failing'`, `runId` and `repos: Array<{ repoName, commit, role, state: CiResultState | 'not_run' | 'not_checked' | 'awaiting_approval' | 'refused', ciRunId: string | null, reason: string | null }>`.
- The page-facing state stays `blocked`, with `stateText` "Blocked: CI failing in core, hosting." or "Waiting for CI checks: core (running)."

**`src/api/delivery.ts`**: add `'waiting_ci'` to the run status enum (l.89-98) and to `DeployRunOutcomeSchema.status`.

**Events**

- `DeployRunCiWaiting` `{ runId, orgId, projectId, env, state: 'pending' | 'failing', repos: CiGateRepo-like snapshot (dates as ISO) }`.
- `DeskItemUpdated` `{ deskItemId, title, body, data? }` in `events/desk.ts`.
- `DESK_SUBKIND.ciBlocked = 'ci_blocked'`.

### 5.2 Runner (`apps/runner`)

- `src/delivery/commit-probe.ts`: when `msg.submodules`, after resolving `rev`, read the gitlinks with `git ls-tree -r -z <rev>` (mode `160000`) and `.gitmodules` with the existing `readSubmodules(repo.localPath, originUrl, { at: rev })` (origin URL: `git remote get-url origin`). Join them on path and return `{ path, remoteUrlNormalized, commit }`.
  - No `.gitmodules`: return `submodules: []`.
  - Never fetch the submodule itself (only the pin is needed).
- Announce `deploy-commit-probe:2`.
- Tests: extend the commit-probe test with a superproject fixture (one submodule, a relative URL).
- Nothing changes in `apps/runner/src/ci/` (the CI executor already checks the hosting commit out with submodules at their pins and runs each repository from its own clone).

### 5.3 Server (`apps/server`)

**Migration `3032_ci_gate.sql`** (the next free number after `3031_ci_runs.sql`)

- `deploy_runs` status CHECK adds `'waiting_ci'`. Recreate `deploy_runs_one_open` with `'waiting_ci'` in the WHERE.
- `ALTER TABLE deploy_runs ADD COLUMN ci jsonb, ADD COLUMN ci_state text`.
- `deploy_trigger_queue.trigger` CHECK adds `'ci_recheck'`.
- New cache table (a git fact cache, not a projection, never rebuilt from events; it says so in a comment):

  ```sql
  CREATE TABLE commit_submodule_pins (project_id uuid NOT NULL, repo_id uuid NOT NULL, commit text NOT NULL,
    pins jsonb NOT NULL, read_at timestamptz NOT NULL, PRIMARY KEY (repo_id, commit));
  -- pins: [{ path, remoteUrlNormalized, repoId|null, commit }]
  ```

**New `src/delivery/ci-gate.ts`** **(revised: built on the landed `ci-runs.ts`)**

- `gatesRequireCi(gates: Array<{ gate: Gate }>): boolean`.
- `ensureCiCommitSet(ctx, { projectId, repo: EnvRepo, commit, workstationId, probes }): Promise<{ ok: true } | { ok: false; reason: string }>`.
  - Cache hit: ok.
  - Otherwise `ctx.services.commitProbe.probe(ws, { remoteUrlNormalized, branch, sha: commit, submodules: true })`. Add `submodules` to `ProbeRequest`, include it in the share key, and pass it through in `CommitProbeHub.onResult`.
  - Map each pin's `remoteUrlNormalized` to `project_repos.remote_url_normalized` (attached repositories only; others are dropped: "every submodule repository *of the project*"). Insert the cache row.
  - Answers `outdated`/`offline`/`timeout` give `ok: false` with the plain reason ("the runner on X must be updated to read the submodules of this version").
- `collectCiFacts(db, { projectId, repo: EnvRepo | null, commit }): Promise<CiGateFacts>`.
  - If `repo` or `commit` is missing, or there is no cache row: `known: false`.
  - The set is `[{ deploy repo, commit, role: 'deploy' }, …pins (role 'submodule')]`.
  - Per repository, call the landed **`latestCiResult(db, projectId, repoId, commit)`** (it maps the repository to its CI file `ciFilePath(name)`, reads `ci_definitions` and returns the newest `ci_runs` row for the current approved sha256 only). Map its answer:
    - `not_checked` → `covered: false` (listed as "not checked").
    - `not_approved` (`awaiting_approval` / `changed`) → `covered: true, awaitingApproval: true` (pending). A change to the CI checks waiting for approval must **not** make a repository silently uncovered; `CiDefinitionApproved` resumes the hold. `not_approved` with `removed` (the file was deleted, removal waits for approval) → same, pending, until the removal is approved.
    - `none` → `covered: true, definitionSha, result: null`.
    - `running|passed|failed|error` → `covered: true, definitionSha: run.definitionSha256, result: { runId: run.id, state, finishedAt }`.
  - For the hold snapshot and the Desk body, keep the `CiRunDto` (`jobs`, `error`) of failing repositories; the gate facts need only the state.
- `ciRequestsFor(facts, { retryErrors }): Array<{ repoId, commit }>`: covered, not `awaitingApproval`, and `result === null`; plus `result.state === 'error'` when `retryErrors`. `failed` is **never** re-requested (a real failure; the Owner re-runs it with "Run again", or GWP-63).
  - `retryErrors` is true only in `requestDeployRunNow` for a request that creates a **new** held run (a merge, an Owner's Deploy, `ci_recheck`). It is false in `reconcileCiHolds` and on reuse of a held run. So an `error` (workstation offline, never picked up, no clone) gets one fresh try per new request, never a loop.
- `snapshot(verdict.ci, runs)` for the event and the DTO.
- `reconcileCiHolds(ctx, projectId)`: see the flow in §4. Details:
  - Rebuild the requester from the run's `requested_by` + `origin`.
  - Call `requestDeployRun({ projectId, env, targets: [target_name], commit: run.commit, commitSource: run.commit_source ?? 'explicit', commitSourceDetail, trigger: run.trigger (rollback never holds), requester, phaseFollowupId })`. A trusted `commitSource` already skips `automatedCommitAllowed`.
  - Afterwards: if that run is still `waiting_ci` and the call did not reuse it (refused for another reason, such as a window or a freeze), append `DeployRunCancelled` for it, so nothing is left hanging.
  - Then `refreshCiBlockNotice(ctx, projectId, env)` for each env touched.
  - Serialize per project with an in-process promise chain plus `pg_advisory_xact_lock(hashtext('ci_reconcile:'+projectId))`. `requestDeployRun` itself is already serialized per env.
- `refreshCiBlockNotice(ctx, projectId, env)`:
  - Key `ci_blocked:<projectId>:<env>`.
  - A failing `waiting_ci` run exists: `upsertDeskNotice` with the title `"<KEY>: <EnvLabel> is blocked: CI fails in <repo> on <short>"`. For several failing repositories: `"… CI fails in <repoA> on <a> and <repoB> on <b>"` (over 280 chars: "and N more").
    - Body (markdown) **(revised: fields of the landed `CiJobResult`)**: for each failing repository, the commit and, when the run ended in `error` or the request was refused, the run-level `error` / refusal message. Then each job with `status` `failed`, `timed_out` or `error`: its name, `summary`, `failingStep.name` and `failingStep.command` (clipped to 300 chars), `durationMs`, and the last ≤ 20 lines of `logTail` (an array of lines, already passed through `redactSecrets` on the runner) run through `maskText` again on the server (as `runs.ts:1364` does for deploy logs). Never copy `logPath` (a path on the workstation). Then the link (below).
    - `data: { projectId, env, runId, repos: [{ repoId, repoName, commit, ciRunId, state, jobs: [{ name, status, failingStep, logTail }] }] }`. GWP-63 hangs "Create a card" on this.
    - Link builder `ciResultLink(projectKey, repoName)` → `/p/<projectKey>/environments#ci-<ciSlug(repoName)>`. The landed web has no page for one CI run: the result is shown by `CiRunResult` inside the repository's section of the **CI checks** block (`id="ci-checks"`). Add `id={`ci-${ciSlug(repo.repoName)}`}` to that section (next to its `data-testid`). The section shows the repository's *newest* run, which may be a later commit; so the Desk item and the hold snapshot carry the failing jobs themselves, and the link is "open CI checks for <repo>".
  - No failing run, and the env's newest run is a deploy that passed the CI gate (or there is no `waiting_ci` run and the item is open): `closeDeskNotice(ctx, key, undefined, 'CI passes again')`.
  - The held run was cancelled by a person, or the gate no longer needs CI: close with `'No deploy waits for CI any more'`.
  - Pending after failing (a new merge is being checked): keep the item open, unchanged. That is the same streak.
- `queueCiRecheck(ctx, cardId)`: when the project has a `waiting_ci` run whose env has **no** `after_merge` and whose `commit_source = 'working-branch'`, upsert `deploy_trigger_queue (trigger 'ci_recheck')` with the same debounce.

**Requesting CI runs (revised: the landed API)**

```ts
const answers = await requestCiRuns(ctx, toRequest.map((r) => ({
  projectId, repoId: r.repoId, commit: r.commit /* full sha */, trigger: 'auto', by: null,
})));
```

- `requestCiRuns` calls `requestCiRun` one by one; each started run is its own `ci.run` command, and the runner runs them in parallel within its own `maxConcurrentCiRuns` queue. No extra cap is needed here.
- Answers: `started` / `in_flight` / `reused` → nothing to do (the next reconcile reads the result). `unavailable` (no project vault, no CI workstation, repository not attached) → set `refused: message` on that repository in the hold snapshot (failing; nothing is stored in `ci_runs`, so the next new request tries again). `not_checked` / `not_approved` → a race with a definition change: ignore, the next evaluation reads the new state.
- Do **not** pass `force` (that is the Owner's "Run again").

**`src/delivery/ci-runs.ts` `onCiRunFinished` (revised: the landed hook)**

- Fill in the existing no-op `onCiRunFinished(ctx, run)`: `await reconcileCiHolds(ctx, run.projectId)`. It runs after every finished run, including the stale-run sweep and the Owner's manual runs. `CiRunDto` has no `projectId`: add it to the hook's arguments (`finishRun` has `run.project_id`) or to `CiRunDto`.
- Avoid an import cycle (`ci-gate.ts` imports `ci-runs.ts`): call it through `await import('./ci-gate.ts')` inside the hook, or keep the hook body in `ci-gate.ts` and register it at server start.

**`src/delivery/gate.ts`**

- `collectGateFacts(db, p)` gains `repo?: EnvRepo | null`. It calls `collectCiFacts` **only if** a caller asks (`p.withCi`), so environments without `ci` do no extra queries.
- `evaluateEnvGate` sets `withCi = gates.some(requires ci)`. It merges `ci` from the per-gate verdicts (they all see the same facts, so it is identical) and exposes `missingOther = missing.filter(m => !ci.missing.includes(m))`.
- Callers in `environments.ts` and `docs-prep-auto.ts` pass `repoId`/`repo`. They get CI facts from the cache with no probe; when there is no cache row the result is `unavailable`, which fails closed and is correct.

**`src/delivery/runs.ts` `requestDeployRunNow`** (inside the per-target loop, after the commit is chosen):

```ts
const needsCi = !trial && !input.rollback && gatesRequireCi(gates);
if (needsCi && commit) {
  if (!FULL_SHA.test(commit)) { /* resolve to the full sha through the probe first (resolveHere(commit)) */ }
  const set = await ensureCiCommitSet(ctx, { projectId: project.id, repo: repoRow, commit, workstationId: ws.id, probes });
  // not ok ⇒ facts.ci.known=false ⇒ gate refuses with the reason (fail closed)
}
finalVerdict = await evaluateEnvGate(ctx.pool, { ...gateInput, commit, repo: repoRow, ciNotReadReason });
if (finalVerdict && !finalVerdict.satisfied) {
  const ci = finalVerdict.ci;
  if (ci && (ci.state === 'pending' || ci.state === 'failing') && finalVerdict.missingOther.length === 0) {
    // HOLD (see below); continue
  } else { refuse('gate_unsatisfied', …); continue; }
}
```

Hold, per target:

- `open` (the existing query, statuses + `'waiting_ci'`) is `queued`/`running`: `run_in_progress`, as today.
- `reuse = open?.status in ('waiting_release', 'waiting_ci') && same hash && same commit`.
- When `!reuse`: cancel `open` (as today), then `DeployRunRequested`.
- Then `DeployRunCiWaiting { state, repos }` (only when it changed from the stored snapshot, to avoid event noise on the periodic pass).
- Outcome `{ status: 'waiting_ci', detail: 'waits for CI checks: …' }`.
- Collect `ciRequestsFor(facts, { retryErrors: !reuse })` (deduped by `repoId|commit`) and `failingEnv = true`.

After the append transaction:

- `requestCiRuns(ctx, …)` as above. After the answers, if any came back `unavailable`, re-snapshot the hold (failing with the refusal) before the notice.
- When failing: `refreshCiBlockNotice`.
- The message: `"<env> waits for CI checks (<repos>) before it is deployed."`

When the gate is satisfied and CI was required, `DeployGateSatisfied.evidence` carries the per-repository CI evidence (audit).

Unchanged on purpose:

- Rollback never needs CI.
- Trials never need CI.
- Signing gate, release decision (`releasedBy`), freeze, window and approvals all run after the hold, on resume, exactly as today ("existing approvals still apply on top").
- A `releasedBy: owner` environment resumes into `waiting_release` (the Owner still presses Release) unless the original requester was the Owner or an Admin pressing Deploy for that same commit.

**Other places that list open run statuses** (add `'waiting_ci'`):

- `projections/delivery.ts`: `DeployGateSatisfied` and `DeployRunQueued` WHERE `status IN ('requested','waiting_release','waiting_ci')`; `DeployRunCancelled` and `DeployRunFinished` WHERE lists. The new `DeployRunCiWaiting` handler sets `status='waiting_ci', ci, ci_state` WHERE `status IN ('requested','waiting_ci')`.
- `delivery/move.ts:257`, `commands/phase-followups.ts:428`, `delivery/recipes.ts:390` (cancel runs of removed envs).
- `runs.ts` `cancelRun` (allow `waiting_ci`, then `refreshCiBlockNotice`).
- `release/docs-prep-auto.ts:63`: treat `waiting_ci` like `waiting_release` (not finished).

**Hooks**

- `onCiRunFinished` (above): `reconcileCiHolds(ctx, projectId)`.
- `ci-checks.ts` after `CiDefinitionApproved` (l.479; approve and remove): `reconcileCiHolds`. A new definition hash means the older results no longer count, so new runs are requested.
- `triggers.ts` `deliveryPass`: handle trigger `ci_recheck` rows: for each matching `waiting_ci` run, `requestDeployRun({ env, targets: [target], trigger: 'request', requester: { kind: 'trigger', name: 'ci_recheck', provenance: 'trigger' } })`, with no commit, so the new tip is resolved.
- After the due triggers, run a cheap safety pass: `SELECT DISTINCT project_id FROM deploy_runs WHERE status='waiting_ci'` → `reconcileCiHolds`, at most once per project per minute (in-memory timestamp). This covers missed events and requests runs that were never created.
- `gateway.ts` `CardFinalized`: also call `queueCiRecheck`.

**`notices.ts`**

- `upsertDeskNotice(ctx, n)`: open item exists and title, body or data changed → append `DeskItemUpdated`; else `raiseDeskNotice`.
- `closeDeskNotice(ctx, key, byUserId?, note?)` passes `note` into `DeskItemResolved`.
- Projection `desk.ts`: `DeskItemUpdated` → `UPDATE desk_items SET title, body, data, updated_at`.

**`environments.ts` `buildStatus`**

- `ciHold = envRuns.find(r => r.status === 'waiting_ci')`.
- Precedence: after `openQ`, before `failed`. It sets `state 'blocked'`, `ci` from `ciHold.ci`, and the `stateText` above.
- Add `waiting_ci` to the `last` exclusion list (`['requested','waiting_release','waiting_ci']`).

**`runs.ts` `previewDeployCommit`** (optional, small): when the env requires `ci`, call `ensureCiCommitSet` (live probe; it writes only the cache) and return `ci` repos with their states. The preview then shows both repositories before deploying (AC 2).

### 5.4 Web (`apps/web`)

- `EnvironmentCard.tsx`: when `status.ci` is set, a banner. Failing: **Blocked: CI failing** naming the repositories. Pending: "Waiting for CI checks". Then one line per repository: name, short commit, state chip (passed / failed / could not run / running / not run / waits for approval / not checked), the reason for `error`/`refused`, and the link to the repository's CI checks section (`#ci-<slug>`, same page).
- `CiChecksBlock.tsx`: add `id={`ci-${ciSlug(repo.repoName)}`}` on the repository section so the links land on it.
- `DeployCommitPreview.tsx`: list `preview.ci` when present.
- `DeployRuns.tsx` / `HistorySection.tsx`: the status `waiting_ci` reads "waiting for CI checks" (amber).
- `pages/Desk.tsx`: `{item.subkind === DESK_SUBKIND.ciBlocked && <CiBlockedBlock data={item.data} />}`. A new `components/desk/CiBlockedBlock.tsx` lists the repositories, jobs, failing steps and log excerpts (`<pre>`, already masked), with links. It can reuse the job rendering of `components/delivery/CiRunResult.tsx` if that is split out.
- Default gate (3.3 A):
  - `answers.ts`: add `Answers.requireCi: boolean`.
    - `answersFromEnv`: `requireCi = gate has checksPassed 'ci'`. `requireTestFirst` = the gate has `envHealthy` (not "any requirement"). `live` = `role === 'live' || gate has envHealthy`.
    - The build functions compose the gate from `requireTestFirst` (envHealthy) and `requireCi` (ci). Other requirements already in an inline gate are kept.
    - A new `test` env defaults `requireCi = ciChecks.repos.some(r => r.covered)`.
  - `EnvironmentDialog.tsx`: a checkbox "Wait for CI checks to pass before this updates", shown when the project has any CI checks.
  - `CiChecksBlock.tsx` (or the test site card): when some repository is `covered` and a `test` env lacks `ci`, an offer "Wait for CI before <Test site> updates" [Turn on]. It uses the existing env save path (preview + publish `onlyEnv`) with the gate gaining `{ checksPassed: 'ci', sameCommit: true }`. The Owner then approves the recipe as for any change.
  - `RulesSection.tsx`: stop hiding `test` envs that have rules.
- Lint at read time: the server route that returns the recipe DTO and the setup state replaces stored `ci_unsatisfiable` items with `ciGateLint(recipe, coveredRepoNames)`. `serverLint` passes `ciCoveredRepos` and drops runner-sent `ci_unsatisfiable`, which older runners still send.

### 5.5 Docs

- `apps/web/src/help/articles/phases.md`: the CI checks section (as in the earlier CI cards), adding the CI gate, the "Blocked: CI failing" state and the Desk item.
- `apps/web/src/help/page-help-content.ts`: Environments.
- `apps/web/src/whats-new/entries/2026-12-xx-ci-gate.md`.
- `docs/USER-GUIDE.md`.

## 6. Acceptance criteria → design

| AC | Where |
|---|---|
| 1. Not deployed until every covered repository passed on the exact commits; the old text is gone | `evaluateGate` ci branch (full sha + `definitionSha` match via `latestCiResult`), the hold in `requestDeployRunNow`, the resume in `reconcileCiHolds`; the text is removed from `gate.ts` |
| 2. Hosting + core submodule: CI on both, both shown | probe v2 + `commit_submodule_pins`; `collectCiFacts` set (deploy + submodule); env card / preview list both. The core run needs a clone of core on the project's CI workstation; without one it is an `error` result shown with "no clone of core on this computer". |
| 3. One repository fails: blocked, card banner, one Desk item with jobs/steps/logs/links | `DeployRunCiWaiting(failing)`, `buildStatus` `ci`, `refreshCiBlockNotice` (`upsertDeskNotice`, `ci_blocked:<project>:<env>`) |
| 4. Two fail: still one item listing both | one key per env; the title and body list every failing repository |
| 5. A further failing merge updates the same item | after_merge → new request replaces the run → still failing → `DeskItemUpdated` on the open item |
| 6. Fix: only changed repositories re-run; auto deploy; item closes "CI passes again"; card clears | `requestCiRun` reuses a passed/failed result for the same (CI file, commit, approved sha256), so an unchanged commit keeps its result; `reconcileCiHolds` resumes (reuse run → `DeployGateSatisfied`); `closeDeskNotice(note)`; the run leaves `waiting_ci` |
| 7. Lint | `lintRecipe` `ciCoveredRepos`; read-time `ciGateLint`; runner lint emits nothing |
| 8. No `ci` in the gate: unchanged, no CI runs | `needsCi` / `withCi` guards; `collectCiFacts` is never called; no probe v2; `reconcileCiHolds` finds no `waiting_ci` |

## 7. Risks and traps

1. **Commit identity.** `after_merge` passes `mergeCommit`, and the pin result passes the pinned head. Both should be full shas. Abbreviated ones must be resolved before requesting CI (`CiRunPayloadSchema` rejects a short sha anyway). Never match CI results by prefix.
2. **Requester authority on resume.** Resuming the *same* commit uses the original requester. A new tip after `ci_recheck` uses `kind: 'trigger'`, so `releasedBy: owner` environments go to the release queue. That respects "existing deploy approvals still apply".
3. **Resume must not deploy another commit.** Resume passes `run.commit` as a trusted `commitSource`, and `reuse` requires the same hash and commit. If the recipe hash changed meanwhile, the held run is cancelled and nothing deploys stale code.
4. **Event noise.** The periodic pass must only append `DeployRunCiWaiting` / `DeskItemUpdated` when the snapshot or content changed.
5. **The wizard rewriting gates** (answers.ts, §2). Without the fix, the first edit of a test site after turning CI on silently drops the gate. Cover it with unit tests.
6. **Old runners.** No probe v2 means a refusal that names the update. Old runners also keep emitting `ci_unsatisfiable`, so filter it on the server.
7. **`docs-prep-auto` readiness.** It now gets real CI facts. With no pin cache it is `unavailable` (not ready), which is the honest answer. Its tests that model a test env with a `ci` gate need fixtures.
8. **Desk item streak boundaries.** A cancelled hold or the gate dropping `ci` must close the item (with its own note). Otherwise an orphan item stays open forever.
9. **Concurrency.** `reconcileCiHolds` can be fired by several CI results at once. The per-project lock plus `requestDeployRun`'s per-env lock make the second call a no-op (the run is no longer `waiting_ci`).
10. **(revised) Error results and retries.** The landed `requestCiRun` never reuses an `error` result, so requesting on every pass would start a new run every minute while a workstation is offline. Only a new request (`retryErrors`) re-requests an `error`; `reconcileCiHolds` never does.
11. **(revised) One CI workstation per project.** `ciRunWorkstation` picks one computer for the whole project (the local vault's computer, else the vault audience). Every covered repository, the submodule repository included, must be cloned there; otherwise its run ends `error` "no clone of <repo> on this computer". The hold shows that reason; the help text says so.
12. **(revised) A CI change waiting for approval.** `approvedCiDefinitions` lists only `approved` files, but a repository whose CI checks were changed (status `changed`/`awaiting_approval`) must stay covered and pending, or editing the CI checks would let a deploy through unchecked. `collectCiFacts` uses `latestCiResult`'s `not_approved` answer for this, not `approvedCiDefinitions`.

## 8. Test plan mapping

- **Shared (unit).**
  - `gate.test.ts`: ci all pass / one fail / one error / refused / missing result / running / awaiting approval / uncovered repository / no covered repository / unknown set / definition hash mismatch / prefix commit not accepted.
  - `gate-text.test.ts`: the new sentence.
  - `recipe-schema.test.ts:193`: with `ciCoveredRepos: []` it warns; with `['core']` no item; `undefined` gives no item.
  - `setup-templates`: the default with and without CI.
- **Runner (unit).** Commit-probe with submodules (relative URL, no `.gitmodules`, a gitlink without a `.gitmodules` entry is skipped).
- **Server (unit, mock runner/probe; `ci_runs` rows written through `CiRunRequested`/`CiRunFinished` as `apps/server/test/ci-runs.test.ts` does).**
  - The set, including the pinned submodule; the cache is reused.
  - Unchanged commits reuse results (no second `CiRunRequested` for the unchanged repository).
  - Hold → `waiting_ci` + `CiRunRequested` per missing repository with `trigger: 'auto'`.
  - `error` result: re-requested once on a new request, never by `reconcileCiHolds`.
  - `unavailable` (no CI workstation): the hold is failing with the message, nothing in `ci_runs`.
  - A CI definition `changed` waiting for approval: the hold stays pending; approval → runs requested.
  - Failing → one Desk item; second failing merge → same item updated (`DeskItemUpdated`), count of open items = 1; two repositories failing → one item listing both; the body has masked log lines and no `logPath`.
  - Pass → `onCiRunFinished` → resume: same run id queued, `deploy.exec` with the held commit; item closed with note "CI passes again".
  - Cancel hold → item closed.
  - An env without `ci`: no probe v2, no `requestCiRun`, same events as before (regression).
  - `releaseFromQueue` with a CI gate.
  - `docs-prep-auto` with a CI gate.
- **Integration with a mock runner** (fail then fix across two merges): one Desk item, then a deploy after the pass.
- **E2E** (tester, since builders may not edit E2E): `e2e/tests/environments.spec.ts` (MSW world): two-repository project, UAT requires `ci`, a failing job blocks with the banner and the Desk item; the fixed commit unblocks and deploys. Browser E2E may be waived as in earlier ledger decisions; the unit and integration tests above must carry the ACs.

## 9. Assumptions about CI runs (3/5), checked against the landed code (revised)

Checked on `de58a9bc` against `apps/server/src/delivery/ci-runs.ts`, `apps/server/migrations/3031_ci_runs.sql`,
`packages/shared/src/delivery/ci-run.ts`, `apps/runner/src/ci/executor.ts`, `apps/runner/src/ci/run-jobs.ts`,
`apps/server/src/delivery/ci-checks.ts` and `apps/web/src/components/delivery/CiChecksBlock.tsx` / `CiRunResult.tsx`.

| # | Assumption | Verdict | What the landed code does | What changed in this design |
|---|---|---|---|---|
| 1 | `requestCiRun(ctx,{projectId,repoId,commit,reason})`, uses the approved sha, dedupes queued/running per (repo, commit, definition) | **Did not hold (shape)** | `requestCiRun(ctx, { projectId, repoId, commit, trigger: 'manual' \| 'auto', force?, by })` → `{ kind: 'reused' \| 'started' \| 'in_flight', run } \| { kind: 'not_checked' \| 'not_approved' \| 'unavailable', message }`. Uses the approved sha256; dedupes a `running` run and reuses a `passed`/`failed` one for the same key (an `error` is never reused). `requestCiRuns` takes a list. | Call sites use `requestCiRuns(..., { trigger: 'auto', by: null })` and map the answer kinds (§5.3 "Requesting CI runs"). |
| 2 | Results per (project, repo_id, full commit, definition_sha256), status queued/running/passed/failed/errored/timed_out, per-job name, status, duration, failing step, masked log tail | **Did not hold (details)** | Keyed by (project, **CI file path**, commit, definition_sha256); `ci_runs.status` is only `running / passed / failed / error` (a run is `running` from the request; `timed_out` is a job status). Jobs: `name, status (passed/failed/timed_out/error/skipped), durationMs, summary, failingStep {index,name,command}, steps, logTail: string[], logPath`. `latestCiResult(db, projectId, repoId, commit)` already returns not_checked / not_approved / none / the newest run for the current sha. | `CiResultState` = the four statuses; `collectCiFacts` uses `latestCiResult`; a repository whose CI change waits for approval stays covered and pending; `error` is failing and is retried once per new request only; the Desk body uses the landed job fields (§5.1, §5.3, risks 10 and 12). |
| 3 | A server-side completion point where `reconcileCiHolds` can be called | **Holds** | `onCiRunFinished(ctx, run)`, a no-op meant for the gate, runs after every finished run (results, unreadable answers, the stale sweep). | Fill it in (needs the project id; avoid the import cycle). The periodic safety pass stays as a backstop. |
| 4 | CI runs dispatches and enforces workstation limits; this card requests all at once | **Holds** | Each run is its own `ci.run` command; the runner's `CiExecutor` queues them under `maxConcurrentCiRuns`. | None. |
| 5 | A submodule repository's CI runs from its own clone at the pinned commit; a refusal with a reason when no workstation can | **Partly did not hold** | The executor checks out any repository's commit from its own clone (`findRepo(remoteUrlNormalized)`), the hosting repository with submodules at their pins. But one workstation runs all CI of a project (`ciRunWorkstation`); a repository not cloned there ends as an `error` run ("no clone of <repo> on this computer"), not a server refusal. The server answers `unavailable` (no row stored) only when there is no CI workstation, vault or repository. | `unavailable` sets `refused` in the hold snapshot (failing); a missing clone is an ordinary `error` result. Risk 11. AC 2 needs no rework of CI runs. |
| 6 | A web view of one CI run (`ciRunPath(projectId, ciRunId)`) | **Did not hold** | No page or endpoint for one run. `CiRunResult` shows the newest run per repository inside the CI checks block of `/p/<projectKey>/environments` (`id="ci-checks"`); `GET /api/projects/:id/ci-runs` lists history. | Link builder `/p/<key>/environments#ci-<slug>` plus an `id` on the repository section; the Desk item and the hold snapshot carry the failing jobs themselves (§5.3 `refreshCiBlockNotice`, §5.4). |
| 7 | Log tails are already masked with `maskText` | **Did not hold (which mask)** | Every byte of a CI log goes through the runner's `redactSecrets` (secret values), not the shared `maskText` (home paths, tokens, e-mails). | The Desk body builder runs each kept log line, summary and failing command through `maskText` before storing, and never copies `logPath`. |

## 10. Size

Large: shared gate/lint/protocol, runner probe, server deploy flow + migration + projections + notices, and web card/desk/wizard, across 4 modules. Risk tier `large` is already set on the card. Suggested build order:

1. shared gate + lint + tests
2. probe v2 (runner + shared + `CommitProbeHub`) + pin cache
3. `collectCiFacts` + hold + resume + migration/projections + `onCiRunFinished`
4. Desk item + env card
5. wizard default/offer + docs
