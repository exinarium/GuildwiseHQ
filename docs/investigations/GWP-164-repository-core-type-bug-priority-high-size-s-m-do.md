# Conflict pre-move checks: install dependencies offline, keep "failed" apart from "could not run"

## The question

Before the runner moves a card branch (or the working branch) onto a conflict resolution that DevOps made in its
scratch clone, `ShiftSupervisor.conflictPreMoveChecks` (apps/runner/src/shifts/supervisor.ts) runs the project's
confirmed checks on the resolution. They run in a fresh detached worktree with no dependencies and no network, so `tsc`
and `biome` are never there. `runHandoffChecks` reports such a check as `status: 'error'` ("missing tool or script"), and
`conflictPreMoveChecks` refuses on every `blocking` row, so every resolution has been set aside since 7 December.
After that, the DevOps result still reads "Resolved: ..." and the server sends the card on as if the branch had moved.

What has to change, and where?

## Findings

### 1. The pre-move step today (supervisor.ts ~5469-5573)

- `applyConflictFf` runs only after a terminal `devops_done` whose summary starts with `Resolved:`. It reads the
  resolution through upload-pack into `refs/guildwise/quarantine/<shiftId>/conflict/<name>-aN` in the main clone
  (`quarantineResolution`, scratch-clone.ts). It calls `conflictPreMoveChecks`, then `promoteHandover`, then
  `applyConflictResolution` (devops/conflict-ff.ts).
- `conflictPreMoveChecks` does two things. First it runs `resolutionGuards` (git/conflict-checks.ts: `tree_revert` and
  mass deletion). Then, when the brief carries `checks.suites` (the server sends them for every conflict request,
  `conflictChecksOf` in runner-gateway/brief.ts), it runs `git worktree add --detach <os tmp>/aom-conflict-check-*
  <candidate>` in the main clone and `runHandoffChecks` with `runs.checkLaunch({ network: 'none' })`. **Nothing is
  installed and no submodule is filled.** Any row in `r.blocking` refuses the move.
- When the move is refused, the only trace is a progress line on the DevOps shift ("<branch> was not moved: ...") and a
  log warning. The quarantine ref stays in the main clone, but nothing names it.

### 2. How a check is classified (checks/run.ts)

`judge()` / `noVerdict()` / `judgePack()` return `error` for very different things:

| Cause | Today | Really |
|---|---|---|
| exit 126/127, or `MISSING_TOOL` text with no finding (`missingTool`) | error | could not run |
| `spawn ... ENOENT`, could not start (`noVerdict`) | error | could not run |
| launch threw (no sandbox, Docker), `!i.launch` | error | could not run |
| stopped (abort), check budget used up, `not run: deadline` | error | could not run |
| timed out (`noVerdict`) | timeout | could not run (no verdict) |
| pack generator non-zero, naming no file (`judgePack`) | error | could not run (it says so itself) |
| job threw (`runScheduled` error row) | error | could not run (runner problem) |
| unsafe `cwd` (`the folder must stay inside the repository`) | error | could not run (configuration) |
| `failed (exit N) without naming a file` | error | **ran and failed**: refuse |
| `the output is incomplete, so it cannot be judged` | error | **ran and failed**: refuse |
| findings (`failed`) | failed | **ran and failed**: refuse |

Normal handoffs must keep refusing on all of these (constraint). So the classification is added **beside** `blocking`
and does not change it.

### 3. The offline install that already exists

- `toolchain/prepare-worktree.ts` `prepareWorktree()` is what every new card worktree already goes through. It detects
  the stacks (`detectStacks` + `STACKS[].deps`, e.g. `pnpm install`), runs each install step through the `launch` it is
  given (the supervisor passes `runs.checkLaunch({ network: 'none' })`), adds `IN_PROJECT_ENV` and `TRUST_LOCKFILE_ENV`,
  and maps an offline miss to a plain sentence (`offlineInstallProblem`). It then restores any tracked or unignored
  file the install changed. `checkLaunch` always adds `OFFLINE_ENV` (pnpm/npm/yarn/corepack/uv/pip offline) and binds
  the **shared package caches** (`sharedCacheRoot(paths)` = `<data dir>/cache`, `cacheEnv`: `pnpm_config_store_dir`
  and the others) writable into the sandbox.
- `devops/dependency-install.ts` `installCacheDir`/`installCacheRoot` (`<data dir>/install-cache/<hash>`) is the
  per-worktree cache of **DevOps online installs** through the egress proxy. It is the wrong entry point here: it is
  online by design and empty for a fresh check folder. **Answer to the planning question: use `prepareWorktree` (shared
  store, offline, via `checkLaunch`), not `installCacheDir`.**
- `toolchain/ensure.ts` `installDependencies` is the workstation toolchain step (unsandboxed, gated by "Install packages
  and tools"). It is not for this either.

### 4. Submodules

- Card worktrees are filled by `initWorktreeSubmodules` → `git/submodule-fill.ts` `fillSubmodules(onlyUninitialised,
  skipLfsSmudge, timeout)`. `resolveSubmoduleSource` prefers the **registered local clone** of the submodule's
  repository (`findRepo`, file protocol only for it). **But when that clone lacks the pinned commit it runs `git fetch
  origin` in it (network)**, and with no local clone it uses the submodule's own URL (network).
- Guildwise-Cloud: `.gitmodules` has one submodule `core` (GuildwiseHQ). Its `pnpm-workspace.yaml` lists
  `core/packages/*` and `core/apps/*` as workspace packages. So **one `pnpm install` at the cloud root installs the core
  packages too**, with the cloud's lockfile. `core/` also has its own `pnpm-workspace.yaml` and `pnpm-lock.yaml`.
  Running `pnpm install` inside `core/` would treat it as a separate workspace and relink `core/apps/*/node_modules`
  against the core lockfile, which breaks the cloud's install. A submodule may get its own install **only when the
  parent's workspace does not already cover it**.

### 5. Server side: why "Resolved" is reported

- `applyDevopsReport` (server commands/devops.ts, `DEVOPS_OUTCOME_DONE`) posts the agent's `summary` verbatim in three
  places: `EnvironmentChanged`, the request thread's handoff message, and `DevOpsRequestCompleted { status: 'done' }`.
  The server never learns whether the runner moved the branch.
- `unparkPass` (dispatcher/bottleneck.ts) decides on `request_status === 'done'`. In the finalize/merge-review flow it
  emits `ConflictResolutionRecorded` + `StageCompleted finalize→merge_review` and posts "DevOps resolved the merge
  conflict" even when the branch never moved. Otherwise it posts "DevOps finished its conflict attempt: Resolved: ..."
  and the card goes to Rework.
- `cards.merge_review` (jsonb, written by `ConflictResolutionRecorded`, cleared by `ReviewRequested`) is what feeds
  `ShiftBrief.mergeReview` and the "Merge review" prompt section (packages/shared/src/prompt/shift-prompt.ts).
- There is no alert at the end of a conflict attempt. The only alert is `conflict_attempt` at the start ("Nothing for
  you to do unless it goes wrong").

### 6. Tests that exist

`apps/runner/test/conflict-ff.test.ts`, describe "quiet-approvals S7", already has a full harness (`boxedConflict`) with
a scratch clone, configured checks and a real conflict. It covers a failing check (`sh -c '... && exit 3'`, which is an
exit with no file named and stays a refusal under the new rule), a passing check, and `tree_revert`. The ledger notes
that "a passing configured check" fails on the base commit in the agent sandbox, so compare it with base rather than
counting it. No test reaches the install step or the server wording.

## Options compared

**Offline install entry point**
- A. `prepareWorktree` on the check worktree, with `checkLaunch({ network: 'none' })`. It reuses the shared store,
  the offline environment, the lockfile trust switch, the restore step and the plain offline-miss sentence. It is the
  same code a card worktree gets, so its behaviour is known. **Chosen.**
- B. `installCacheDir` / `runDependencyChange` (DevOps install). It is online through the proxy and keyed per worktree:
  it breaks the "no network" constraint and starts each time with an empty cache.
- C. Copying or symlinking `node_modules` from the card worktree. It is fast, but the lockfile may differ after the
  merge, so the checks would run against the wrong dependencies. A box-written worktree would also leak into the
  runner's trusted path. Rejected.

**Where "could not run" is decided**
- A. Add a `couldNotRun` list to `RunChecksResult`, computed in `runJob` from the real cause. `blocking`, `refusal`
  and `summary` stay byte-identical, so normal handoffs do not change. **Chosen.**
- B. Change `CHECK_STATUSES` (a new `not_run` status). It touches the shared schema, the server, the web and every
  judging path, and changes normal handoffs. Rejected.
- C. Parse `summary` strings in the supervisor. Fragile. Rejected.

**How the server learns the outcome**
- A. The runner attaches its own measurement `conflictMove` to the `devops_done` data, the same pattern as
  `e2eChanges`: it strips any agent-sent copy and writes its own. **Chosen.**
- B. A new runner→server message. More protocol for no gain.

**Set aside → request status**
- `failed`. Then `unparkPass` takes its existing "could not resolve" branches: back to Build in the merge-review flow,
  Rework otherwise. The next attempt (2 of 2), then the desk escalation, work as today. Keeping `done` would keep
  sending a card whose branch never moved to merge review, which is the loop we see now. **Chosen: `failed`.**

## Recommendation and design

### A. Runner: checks/run.ts (shared classification, normal handoffs unchanged)

1. Add an internal cause to the verdicts: `type Verdict = Pick<...> & { noRun?: string }`.
   `noVerdict()` sets `noRun` for aborted, spawnError and timedOut. `missingTool()` sets it. `judgePack()`'s
   "could not run here" branch sets it. Do **not** set it for "failed without naming a file" or "output incomplete".
2. In `runJob`, carry it on `JobRow` as `notRun?: string` (the reason sentence, at most 300 characters):
   - `fail(...)` for unsafe cwd, budget/deadline, `!i.launch` and a launch that threw: `notRun = summary`;
   - check jobs: `notRun = verdict.noRun ? verdict.summary : undefined`;
   - unit jobs: also when `environmentProblem(...)` matched (not used by the conflict path, but it keeps the meaning
     the same);
   - the `runScheduled` error row: `notRun = message`.
   Cached rows are never error/timeout, so the cache needs no change.
3. `RunChecksResult` gains
   `couldNotRun: Array<{ name: string; command: string; reason: string }>`, the subset of `blocking` whose row has
   `notRun`. Keep it parallel to `logs` (an array `notRuns[]`, also reordered in the `CHECK_EVIDENCE_MAX` splice).
   `blocking`, `refusal` and `summary` are computed exactly as now.
4. `refusalText` is untouched. Existing tests in `handoff-checks.test.ts`, `handoff-checks-offline.test.ts` and the
   judge unit tests must pass unchanged. Add unit cases: missing tool → in `couldNotRun`; `exit 3` naming no file → not
   in it; findings → not in it; launch throws → in it; timeout → in it.

### B. Runner: submodule-fill.ts (offline fill)

Add `offline?: boolean` to `SubmoduleFillDeps` (or `FillOptions`). In `resolveSubmoduleSource`, when `offline`:
- use the registered local clone only if it **already has** the pinned commit (no `fetch origin` under its lock);
- otherwise return a marker so that `fillOne` returns
  `{ status: 'skipped', detail: 'offline: the pinned commit <sha10> is not in the local clone' }`, or
  `'offline: no local clone of this repository is registered on this workstation'`. Never fall back to the
  submodule's URL or to `httpsRetry`.
Card worktrees keep calling it without `offline` (unchanged).

### C. Runner: prepare-worktree.ts (submodule dependency folders)

- Add `extraDirs?: string[]` to `PrepareWorktreeInput`: worktree-relative folders (validated with `isSafeRelativeDir`
  and `normalizeProjectPath`) whose stacks are installed after the project folder's, through the same loop. Factor the
  per-folder loop into a local function. Each step's name gets the folder as a prefix, e.g.
  `core: pnpm install`.
- Add an exported helper `submoduleInstallDirs(worktree: string, filled: string[]): string[]`. It returns the filled
  submodule paths that hold their own manifest **and** are not covered by the root's workspace. In this repository
  "covered" means the root `pnpm-workspace.yaml` `packages:` list has an entry equal to the path or starting with
  `<path>/`; for npm/yarn, the root `package.json` `workspaces` (array or `{ packages }`) is read the same way. Use a
  small line parser for the YAML list; do not add a YAML dependency. For Guildwise-Cloud this returns `[]`: the root
  install covers `core/`.

### D. Runner: supervisor.ts `conflictPreMoveChecks` / `applyConflictFf` / `submit`

New return type:

```ts
type PreMove =
  | { refused: string; by: 'guard' | 'check' | 'other' }
  | { refused: null; notRun: Array<{ name: string; command: string; reason: string }>; summary: string };
```

Order inside `conflictPreMoveChecks` (the guards stay first and return before anything else):

1. `head` missing → `{ refused, by: 'other' }`. `resolutionGuards` not ok → `{ refused: g.reason, by: 'guard' }`.
   Nothing about dependencies or checks can change this.
2. No suites → `{ refused: null, notRun: [] }`.
3. `!this.deps.runs` → not a refusal: every suite goes in `notRun` with the reason "the checks cannot run on this
   computer (no check sandbox)".
4. `git worktree add --detach` fails → refusal `by: 'other'` (that is the resolution itself, not a check). Put the
   folder under the runner data dir, e.g. `join(this.deps.paths.root, 'conflict-checks', <shiftKey>-<rand>)`, instead of
   os tmp, so pnpm hardlinks from the store on the same filesystem. Worktrees inside the data dir are re-opened by
   `sandboxCommand` (`--bind` after the mask).
5. When the folder has `.gitmodules`: `fillSubmodules(wt, { findRepo: this.deps.findRepo, offline: true },
   { onlyUninitialised: true, skipLfsSmudge: true, timeoutMs: 120_000 })` (host side, hardened `git()`, as for card
   worktrees). Turn the result into one `PrepStep` the same way `fillWorktreeSubmodules` does (factor that mapping out
   into a small function and reuse it).
6. `(this.deps.prepareWorktree ?? prepareWorktree)({ worktree: wt, launch: (argv, key) => runs.checkLaunch({ key:
   `${shiftKey}-cp-${key}`, worktree: wt, argv, network: 'none' }), platform, trustLockfile:
   config.prepTrustLockfile !== false, submodules: <step>, extraDirs: submoduleInstallDirs(wt, filledPaths), budgetMs:
   CONFLICT_PREP_BUDGET_MS /* 5 min */ })`. Add a progress line: "installing the dependencies for the checks before the
   move (offline)", then "dependencies for the checks: <done steps> in Ns" or "not fully installed: <failed/skipped
   detail>".
7. `runHandoffChecks` as today (no `units`, no `scope`).
8. Classify:
   - `prepIncomplete = !prep.ok || prep.steps.some(s => s.status === 'skipped')`;
   - `notRun = r.couldNotRun` plus, **when `prepIncomplete`**, every other blocking row with the reason `"<its summary>;
     the dependencies could not be installed offline (<first failed or skipped step detail>)"`. This follows the
     constraint: an offline install that cannot finish makes the affected checks "could not run", not failures;
   - `failed = blocking` rows not in `notRun`. If there are any, return `{ refused: 'the checks refused the resolution:
     ' + <refusal of only those rows>, by: 'check' }`. Build the text from those rows' `name: summary` (at most 1500
     characters), not from `r.refusal`, which also lists the not-run rows and agent-oriented advice.
9. `finally`: remove the launch tmps; `git worktree remove --force <wt>`; `rmSync`; if the remove failed, `git worktree
   prune` in the main clone.

`applyConflictFf` records a runner-measured outcome on the shift, `s.conflictMove`:

```ts
interface ConflictMove {            // shared: ConflictMoveSchema (see E)
  status: 'applied' | 'set_aside' | 'not_applied';
  target: 'card' | 'working';
  branch: string;
  repoPath: string;
  sha?: string;                     // applied
  quarantineRef?: string;           // set_aside: q.ref
  reason?: string;                  // set_aside / not_applied
  refusedBy?: 'guard' | 'check' | 'other';
  checksNotRun: Array<{ name: string; command: string; reason: string }>;
}
```

- `quarantineResolution` not ok → `not_applied` (no ref exists).
- Any refusal after `q.ok` (pre-move checks, `promoteHandover` throw, or `applyConflictResolution` returning
  `moved: false`) → `set_aside` with `quarantineRef: q.ref`. Progress and log text: `<branch> was set aside: <why>; the
  resolution is kept on <q.ref> in <repoPath>`.
- `moved: true` → `applied` with `sha`, `checksNotRun`. Progress line: `checks that did not run before the move (review
  and test run them again): <name> (<reason>); ...`.
- The path without a scratch clone keeps its behaviour and maps to applied/not_applied.

`submit()`, in the `report.kind === 'outcome'` block after `toSend` is parsed, for `outcomeId === 'devops_done'`: drop
any `conflictMove` the agent sent (`const { conflictMove: _forged, ...clean } = toSend.data`). Then, when
`s.conflictMove` is set, write `toSend.data = { ...clean, conflictMove: s.conflictMove }`.

### E. Shared (packages/shared)

- `devops/index.ts`: `ConflictMoveSchema` (as above, every string capped, `checksNotRun` max 20, default `[]`) and
  `DevopsDoneDataSchema.conflictMove: ConflictMoveSchema.optional()`.
- `events/devops.ts` `DevOpsRequestCompleted`: `conflictMove: ConflictMoveSchema.optional()`.
- `events/code-v6.ts` `ConflictResolutionRecorded`: `checksNotRun: z.array({ name, command, reason }).max(20).optional()`.
- `protocol/runner.ts` ShiftBrief: `conflictChecksNotRun: z.array({ name, command, reason }).optional()`.
- `prompt/shift-prompt.ts`: when `brief.conflictChecksNotRun?.length`, add a section "Checks that did not run after the
  conflict resolution": "The runner applied a merge-conflict resolution to this branch, but these checks could not run
  before the move. Run each one now in your worktree and treat a failure like any other finding: - `<command>`
  (<name>): <reason>".
- `testing/index.ts` `DESK_SUBKIND.conflictSetAside: 'conflict_set_aside'`.

### F. Server

- `commands/devops.ts` `applyDevopsReport` (`DEVOPS_OUTCOME_DONE`): `const move = data.data.conflictMove`.
  `const { status, summary } = conflictResult(data.data.summary, move)`, a new pure helper. Put it in a new
  `commands/conflict-result.ts` so it can be tested directly.
  - no move → `{ status: 'done', summary }` (unchanged);
  - `applied` → `done`; summary = agent's text + `\n\nApplied: the runner moved <branch> to <sha10>.` + (if
    `checksNotRun`) `\nChecks that did not run before the move (review and test run them again):\n- <name> (<command>):
    <reason>`;
  - `set_aside` → `failed`; summary = `Set aside: the runner did not apply DevOps's resolution to <branch>. Reason:
    <reason>. The resolution is kept on the quarantine branch <quarantineRef> in <repoPath>.` + `\n\nDevOps's note:
    <agent text with a leading "Resolved:" removed>`;
  - `not_applied` → `failed`; the same shape, starting `Not applied: ...` with no ref.
  Use that `summary` for `EnvironmentChanged.summary`, the thread handoff message and `DevOpsRequestCompleted` (with
  `status` and `conflictMove: move`).
  For `set_aside`/`not_applied`, also append a Desk alert: `DeskItemCreated { kind: 'alert', subkind:
  conflictSetAside, pinned: true, blocking: false, cardId/projectId (from req.card_id, or context.projectId for a
  working-branch conflict) }`. Title: `<REF or repo name>: the conflict resolution was set aside`. Body: the reason,
  "the resolution is kept on the quarantine branch `<ref>` in `<repoPath>`", how to look at it
  (`git -C <repoPath> log -1 <ref>`), and what happens next (the card goes back to Rework or Build; DevOps tries again
  up to 2 attempts, then the conflict comes to the desk).
- `projections/devops.ts` `DevOpsRequestCompleted`: when `p.conflictMove`, also
  `context = COALESCE(context,'{}'::jsonb) || jsonb_build_object('conflictMove', $5::jsonb)`. No migration.
- `dispatcher/bottleneck.ts` `unparkPass`: select `r.context->'conflictMove' AS conflict_move`. In the resolved
  merge-review branch, pass `checksNotRun` into `ConflictResolutionRecorded` and list them in the card message. In the
  Rework branch, list them in the card message. The failed branches already quote `result_summary`, which now begins
  "Set aside: ... quarantine branch ...". Replace the wording "DevOps finished its conflict attempt" with "The runner
  applied DevOps's resolution" when `conflict_move.status === 'applied'`.
- `projections/code-v6.ts` `ConflictResolutionRecorded`: store `checksNotRun` in `merge_review`.
- `runner-gateway/brief.ts` `leanBrief`: when `card.merge_review?.checksNotRun?.length` and the stage is in
  `REVIEW_SIDE` or `test`/`qa_steps`, set `out.conflictChecksNotRun`. In the Rework flow the builder's next handoff
  re-runs every configured check with full dependencies (runner-enforced), and `ReviewRequested` clears `merge_review`,
  so the note lives exactly as long as it is owed.

### G. Docs

- `apps/web/src/help/articles/devops-and-hygiene.md` `#conflicts`: before the move, the runner installs the project's
  dependencies offline from the workstation's shared package store and fills submodules from their local clones (no
  network). A check that runs and fails sets the resolution aside. A check that cannot run (missing tool, the offline
  install could not finish, no check sandbox) does not: the runner applies the resolution and names the checks on the
  card, and review and test run them again. The guards (a resolution that restores an earlier commit, or deletes a mass
  of files) always set it aside. A set-aside result and its desk alert say "set aside", give the reason and name the
  quarantine branch (`refs/guildwise/quarantine/...` in the repository's local clone). Then **run the assistant pack
  generator** (`ASSISTANT_PACK_COMMAND`) and commit the result, or the pack check refuses the handoff.
- `docs/RUNNER.md`, "DevOps request folders and scratch clones": add a short "Checks before a conflict move" bullet
  with the same order (guards → worktree → offline fill → offline install → checks → classify) and the progress/log
  lines.

## Mapping to the acceptance criteria

| Criterion | Design |
|---|---|
| Dependencies installed offline from the existing cache | D5–D6: `prepareWorktree` via `checkLaunch({ network: 'none' })` + `OFFLINE_ENV` + shared store |
| Submodule filled and its deps installed (Cloud) | B (offline local-clone fill) + C (`submoduleInstallDirs`: covered by the root workspace for Cloud, its own install otherwise) |
| Failed check still refuses, branch unchanged | D8: `failed` rows → `{ by: 'check' }` → `set_aside`, no move |
| Could-not-run applies, named in result, record and progress | A (`couldNotRun`), D8, `conflictMove.checksNotRun` → server summary, `DevOpsRequestCompleted.conflictMove` (request context), card message and `ConflictResolutionRecorded` |
| Visible to review and test | F: `merge_review.checksNotRun` → `conflictChecksNotRun` brief + prompt section; Rework flow: the builder handoff re-runs them |
| Guards always refuse | D1: the guards run first and return before checks or installs |
| Set-aside wording names the quarantine branch, never "Resolved" | D (`set_aside` + `quarantineRef`), F (`conflictResult`, Desk alert, status `failed`) |
| Automated tests | below |
| Help article updated | G |
| Devbox: next core and cloud merges land | manual check after deploy (QA) |

## Tests (apps/runner/test, apps/server/test, packages/shared)

1. **run.ts unit** (new cases in the existing handoff-checks tests): the `couldNotRun` membership listed in A4, and
   that `blocking`/`refusal`/`summary` are unchanged for the same inputs (the existing assertions stay).
2. **submodule-fill offline**: with a local clone that has the pin → `filled` via the mirror; without the pin →
   `skipped` with no `fetch` (spy on `git` or check the mirror's refs did not change); with no local clone → `skipped`,
   the URL is never used.
3. **submoduleInstallDirs**: a Cloud-shaped toy (root `pnpm-workspace.yaml` with `core/apps/*`) → `[]`; a submodule
   not in the workspace with its own `package.json` → `['sub']`.
4. **conflict-ff.test.ts "quiet-approvals S7"**, extended with `boxedConflict`:
   - deps available: inject `prepareWorktree` wrapping the real one with a `stacks` override whose step creates
     `node_modules/.installed` (`.gitignore` it in the toy repo), plus a check `sh -c 'test -f node_modules/.installed'`
     → the branch moves. Assert that every prep launch used `network: 'none'` (spy on `runs.checkLaunch`).
   - submodule: a toy repo with a submodule whose repository is registered (`findRepo`) → the check sees
     `sub/<file>` and the prep got `submodules.status === 'done'`.
   - check fails (existing `exit 3`, and a findings case) → branch unchanged, `conflictMove.status === 'set_aside'`,
     `refusedBy: 'check'`, `quarantineRef` matches `refs/guildwise/quarantine/<shiftId>/conflict/TOY-1-a1` and that ref
     exists in the main clone.
   - check cannot run: `cmd: ['definitely-not-a-tool-xyz']` (spawn ENOENT, or 127 under bwrap) → the branch moves,
     `conflictMove.status === 'applied'`, `checksNotRun[0].name === 'lint'`, a progress line names it. Also a prep that
     fails (stack step `sh -c 'echo ERR_PNPM_NO_OFFLINE; exit 1'`) plus a check that then fails → applied with the
     "could not be installed offline" reason.
   - guards: `tree_revert` with a passing check, `tree_revert` with a not-runnable check, and a mass deletion (delete
     more than `AUTOCOMMIT_MAX_DELETED_FILES` files in the resolution) → refused, `refusedBy: 'guard'`, branch
     unchanged.
   - forged data: the agent's report carries `data.conflictMove: { status: 'applied' }` on a refused resolution → the
     sent report has the runner's `set_aside`.
   Read the report the harness server received (`h.server.of('shift.report')`) for the `conflictMove` assertions.
5. **server**: `conflictResult` unit tests (applied with/without not-run; set aside starts "Set aside:", contains the
   reason and the ref, does not start with "Resolved" and has no "Resolved:"). `applyDevopsReport` with a set-aside
   move → `DevOpsRequestCompleted.status === 'failed'` and a `conflict_set_aside` Desk alert naming the ref. Do the
   same for the `unparkPass` messages, and check that `conflictChecksNotRun` reaches a merge_review and a test brief.
6. Existing suites: handoff-checks*, prepare-worktree, conflict-ff, devops-app-supervisor, and the server devops and
   bottleneck tests. Run them file by file. "a passing configured check" in conflict-ff fails on the base commit in the
   agent sandbox (ledger): compare it with base.

## Risks and traps

- **Wait time of `aom devops-done`.** The install (up to 5 min) and the checks (`CHECKS_BUDGET_MS` = 6 min) now run
  while the agent's report waits. Make sure the IPC report wait of a DevOps shift is not shorter than about 12 minutes.
  If it is, give the install its own smaller budget (a prep timeout is "could not run", so it is safe).
- **Do not install inside a covered submodule** (Cloud's `core/`): it relinks the parent's workspace packages. That is
  what `submoduleInstallDirs` is for.
- **Box-controlled content.** The candidate's `.gitmodules` and lockfile come from the box. Host-side work is limited
  to hardened `git submodule update` from **registered local clones** (offline: no URL, no fetch). Every install and
  check runs in the check sandbox with no network. The scratch-clone tamper checks (`scratchTampered`) and the
  upload-pack read are untouched.
- **`git worktree remove --force` with a filled submodule** works (`--force` is required and already passed). Keep the
  `prune` fallback so `.git/worktrees/<name>/modules` does not pile up.
- **Normal handoffs** must not change. `blocking` stays exactly as is; only the conflict path reads `couldNotRun`.
- **Request status `failed`** for a set-aside resolution sends the card through the existing "could not resolve"
  paths (Build in the merge-review flow, Rework otherwise) and counts toward the 2 attempts. That is intended. The
  existing quarantine refs of the 12 affected branches are not touched (out of scope; the manager decides).
- Older servers ignore `conflictMove` (zod strips unknown keys), so the runner and the server can deploy in either
  order.
- Scope: about 400–500 changed lines across the runner, shared and server code plus tests. Marked large.

## E2E

No E2E spec change. Runner and server behaviour is covered by unit and integration tests in apps/runner/test and
apps/server/test.
