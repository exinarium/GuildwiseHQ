# GWP-598: Repair actions for packages, stopped shifts and checks

Part 3 of GWP-586 (owner label Card 70). Target branch: development.

This design was first written before GWP-597 (the repair-action framework) landed. It was then checked against the landed
framework (development `cd003f052`). **Section 10 lists what changed in that review, and it takes precedence.** The
sections below were updated to match it.

**Needs the owner's approval before the build** (card constraint). Section 7 collects the decisions the owner is asked
to approve.

---

## 1. Question

Three more named actions go into the repair-action framework: `reinstall-packages`, `clear-stopped-shift` and
`restart-check`. For each one, the design must settle:

- what "stopped" means for a shift, so that a running shift is never cleared;
- what the backup of an install is, and how an install is undone;
- which checks may be restarted, where their commands come from (never from the request: there is no free shell), and
  whether a restarted check needs an undo;
- how the framework's refusals apply to each action (shift in the folder, another project, a secret, a sign-in, a
  protected branch).

## 2. Findings (code read at development `1a1aac3cd`, framework re-read at `cd003f052`)

### 2.1 Packages

- **No `installDependencies` export exists** (the planner found the same). These are the pieces that can be reused:
  - `prepareWorktree` (`apps/runner/src/toolchain/prepare-worktree.ts:156`) installs the project folder's dependencies,
    plus `extraDirs`: submodule folders that the root workspace does not cover, from `submoduleInstallDirs` (l.397). It
    runs in the run-step sandbox (`launch`, which is `RunsManager.checkLaunch`, offline). It sets `CI=true` and passes
    `TRUST_LOCKFILE_ENV`. Afterwards it restores any tracked file it changed and removes new unignored files (step 4,
    l.219). `offlineInstallProblem` (l.83) explains install failures. The `stacks` hook (l.59) can replace the
    dependency steps.
  - `depCommand` (`toolchain/ensure.ts:791`) and the stack table (`toolchain/stacks.ts`). The Node stack's install step
    is a plain `<pm> install` (l.308). With `CI=true`, pnpm makes that frozen. npm, yarn and bun are not frozen there.
  - `runDependencyChange` (`devops/dependency-install.ts:962`) is the existing **online** path, behind
    `aom devops install`. It stages and scans the files and runs the install boxed. Egress goes only to the allowed
    registries (`DEFAULT_REGISTRY_HOSTS` plus policy `installRegistries`). It uses script-free flags unless the
    repository is allowed scripts, and copies `node_modules` back one package folder at a time. A `running` set stops
    two installs from running in one worktree at once.
  - `OFFLINE_ENV` / `TRUST_LOCKFILE_ENV` (`checks/offline-env.ts`).
- **What GWP-581 really was** (ledger 4692cd4a). A `pnpm -C core/e2e exec` installed the `core` workspace a second time
  (`core/node_modules`, `core/apps/*/node_modules`). That made a second copy of `@types/react`, and the typecheck failed
  with "Two different types with this name exist" (TS2322). The owner fixed it by hand: removed the worktree's
  `node_modules` folders, then ran `pnpm install --frozen-lockfile` from the runner's store. GWP-121 and GWP-282 follow
  the same pattern (ledger 41a670f4, 19b6b7da). So "duplicate or stray installed copies" means **`node_modules` folders
  that the lockfile install does not create**. Reinstalling over them does not remove them, so they must be moved away
  first.
- `box/restore-points.ts` (restore points of tool folders) copies content by digest and has a 2 GB limit. That is the
  wrong tool for `node_modules`, which can be several GB and is rebuilt from the lockfile anyway. A rename on the same
  filesystem is O(1) and keeps exactly what was there.

### 2.2 Shifts and their leftover state

- A running shift lives in `ShiftSupervisor.active` (`shifts/supervisor.ts`, `ActiveShift`). While it runs, it is also
  saved in `<dataDir>/active-shifts/<shiftId>.json` (`persist` / `forget`).
- All per-shift teardown happens in the `finally` of `handleStart`. In order: card fence, read-only checkout and prep
  worktree removal, credential revoke, delegates, browser, `checkAbort`/`stopAbort`, `releaseWorktree` (the worktree
  hold), `releaseCardBarrier`, `detachClone`, `active.delete`, `releaseWriter`, job caches. If `run()` never returns
  (a hung end path: a git call, a check or a report that never settles), none of this runs, and the shift stays in
  `active`.
- The heartbeat reports `supervisor.activeShifts()` (`runner.ts`), and the server renews the card's lease for every
  reported shift (`runner-gateway/handlers.ts`). So **a shift stuck in `active` keeps its card claimed forever**, and
  the card cannot start a new shift. When the runner stops reporting a shift, the server releases the claim after
  `LOST_AFTER_MISSED_HEARTBEATS`, with `runner_lost_shift`. A clear needs nothing more from the server than that
  existing path.
- In-memory holds that can leak when an end path is stuck or crashed:
  - the worktree hold, `holdWorktree` / `worktreeUsers` (`adapters/sandbox-placeholders.ts`). GWP-597's
    "a shift works in the folder" refusal reads it (`worktreeHolders` / `otherHolders`), so a leaked hold blocks every
    repair on that worktree;
  - the card barrier, `CardBarrier` (`shifts/card-barrier.ts`). When a hold leaks, the next shift waits
    `SIGN_OFF_WAIT_MS` (120 s) and then goes on.
- A session's processes carry `AOM_SHIFT_ID` and `AOM_SHIFT_ENV_FILE` in their environment
  (`session/shift-credential.ts`). `shifts/orphans.ts` already finds this runner's session processes through
  `/proc/<pid>/environ` (Linux only). `RuntimeSession` exposes no pid, so the environment scan is the reliable
  liveness test.
- The runner launches handoff-check processes itself (`runs.checkLaunch`, `minimalHostEnv`), not the agent, and
  `s.checkAbort` ends them.

### 2.3 Checks

- Handoff checks run only inside a live shift (`handoffChecks` → `runHandoffChecks`, `checks/run.ts`). The suites come
  from the server brief (`checksBrief`, `apps/server/src/runner-gateway/brief.ts`): `checkSuites(s, repo)` (format,
  lint, typecheck…), `unitSuites(s, repo)` and the built-in assistant pack check.
- The "cached verdict" of GWP-121, GWP-282, GWP-303 and GWP-397 is `s.checkCache`. It lives **only in the memory of the
  running shift**, and `error` and `timeout` are never cached. A repair action is refused while a shift works in the
  folder, so it can never reach that cache (5.3.4).
- `aom maintenance ci-rerun` already re-runs CI. CI is not a check of this action.

### 2.4 The landed GWP-597 framework (as it really is)

- **Action shape** (`apps/runner/src/devops/repair/types.ts`): `RepairAction<P> { name, params (zod), summary,
  readOnly?, plan(ctx, p) → RepairPlan | {nothing} | {refused}, apply(ctx, plan), verify(ctx, plan) → string | null,
  after?(ctx, plan) }`. A plan declares `touches { refs, head, index, worktreeFiles, files[] }` plus `describe` and
  `data`.
- **Flow** (`service.ts` `runRepair`): parse → DevOps-only → `resolveRepairTarget` (card, protected branch, secret,
  sign-in, other project, holders, `cardShiftActive`) → card fence → `withRepoLock(clone)` → `withWorktreeHeld` →
  busy re-check → `plan` → `planRefusal` → dry run → `captureState` → `pruneBackups` → **`createBackup` (generic: only
  the touched refs, HEAD, the index and single regular files or symlinks)** → `apply` → `verify` → if either fails,
  `restoreBackup` (generic) → `after` → audit → report (`undoHint`) → card comment → fence refresh.
- **Backup** (`backup.ts`): `<dataDir>/repairs/<id>/` with `manifest.json`, the files, the index and anchor refs. A
  directory in `touches.files` throws `BackupError` ("is not a regular file"). Retention is 30 days, then the oldest go
  until everything left fits in **2 GB**. The pruning runs before every repair, and `dirBytes` walks each backup
  completely.
- **Undo** is a separate generic action `undo --id <rp-…>` (`actions/undo.ts`). It refuses when the manifest is
  missing (`expired`), when the record is from another card, when it was already undone, or when there is no `after`
  (`not_undoable`). When the touched state changed since (`changed_since`), it calls `restoreBackup` and checks
  `stateDiff(before, now)`.
- **Audit** (`audit.ts`): a local JSONL line plus a server `devops.audit` entry of kind `repair`. The structured part
  holds only the state summary `{ head, refs, dirty }`. The action's details go only into the free-text `report`
  (server `command`, at most 2000 characters).
- **Request path:** `aom repair <action>` → IPC rpc `devops.repair` → the runner answers in-process
  (`supervisor.repairRpc` → `repairRpc` → `runRepair`). The call is **synchronous**. The server is not asked per call.
  The card facts (`ref`, `branch`, `worktreePath`, `remoteUrlNormalized`, `workingBranch`, `project.key`) come from the
  DevOps shift start, `msg.devops.card`, built by `buildDevopsShiftStart`. A card agent may *name* a repair when it
  files the request (`aom devops --repair …`). The server checks that name with `RepairRequestSchema` and passes it on
  as `msg.devops.repair`.
- **Holds:** the repair holds the **clone-wide** in-process `withRepoLock` and the worktree hold (`runner:repair:<name>:n`)
  for the **whole** plan-to-verify span. A shift start waits for it only indirectly: `ensureWorktree` takes the same
  repo lock (`git/worktrees.ts:176`).

## 3. Options compared

| Topic | Option A | Option B | Choice |
|---|---|---|---|
| Install backup | **Move the existing `node_modules` folders aside (rename into the backup folder) and record a manifest** | Record only (lockfile hash, HEAD). Undo is then "reinstall again", which cannot bring back the earlier state | **A**: a real undo, O(1), and taking the backup moves the stray copies out of the worktree as a side effect |
| Install source | **Offline from the shared store (the preparation's own path); online only when asked, through `runDependencyChange`** | Always online | **A**: no new network path, and the online fallback is the existing registry-only, staged and scanned path |
| Stray detection | **Move every `node_modules` under the worktree aside and reinstall cleanly; report which ones the install did not recreate** | Diff against a computed "expected" list and remove only the extras | **A**: simpler and exact, because the stray set *is* what the install does not recreate. B has to guess pnpm's layout |
| "Stopped" | **No process carries the shift's id, plus a grace period, plus no report waiting for the server** | The session's stream ended | **A**: child processes can live on after the stream ends, and a report in flight could still be accepted |
| Clearing on the server | **Stop reporting the shift; the server's existing lost-shift rule releases the claim** | A new `shift.cleared` message | **A**: no protocol change, and it reuses a tested path |
| restart-check command source | **The server sends the card's restartable checks in the DevOps shift start; the runner resolves the name against that list** | The runner keeps a copy of the suites, or a new server hop per call | **A**: the server already owns the suites, DevOps sends only a name, and no new round trip is needed (section 10, A4) |
| restart-check result | **Reported to DevOps, audited, and posted on the card thread; never written as build evidence** | Replaces the card's check evidence | **A**: DevOps must not be able to pass a gate on a builder's behalf |

## 4. Recommendation (summary)

Build the three actions on the GWP-597 framework, as designed below, with the small framework extensions in 5.0:

- `reinstall-packages` moves every `node_modules` aside into the install backup and reinstalls frozen and offline from
  the lockfile. It checks that the lockfile is byte-identical and rolls back automatically on failure. Undo puts the
  moved folders back.
- `clear-stopped-shift` releases what a dead shift still holds: its `active` entry, persisted record, worktree hold,
  card barrier, credential, and its check and prep processes. It is refused unless no process carries the shift's id,
  the grace period has passed and no report is pending. By design it cannot be undone (5.2.6).
- `restart-check` runs one named restartable check (a confirmed check, a unit suite, or the assistant pack check) on
  the card's committed head, in the check sandbox, offline. It reports the new verdict and restores anything the check
  wrote. It changes nothing that would need an undo.

---

## 5. Design

### 5.0 Shared pieces and framework extensions

**Action names and parameters** go in `packages/shared/src/devops/repair.ts`. Add the three names to
`REPAIR_ACTION_NAMES` and add three branches to `RepairRequestSchema`, so that a card agent can also name them with
`aom devops --repair`:

```ts
export const ReinstallPackagesParamsSchema = z.object({
  online: z.boolean().optional(),               // allow the registry fallback (existing allowed sources only)
}).strict();
export const ClearStoppedShiftParamsSchema = z.object({
  shift: z.string().uuid().optional(),          // default: the one stopped shift the runner holds for the card
}).strict();
export const RestartCheckParamsSchema = z.object({
  check: z.string().trim().min(1).max(60),      // a NAME, never a command
}).strict();
export const RepairStatusParamsSchema = z.object({ id: z.string().regex(REPAIR_ID), waitMin: z.number().int().min(0).max(10).optional() }).strict();
```

None of the three takes a path, a command, a package name or a branch. The target is always the request's own card
(`msg.devops.card`), exactly as for the 597 actions.

**Server-attached facts** (section 10, A4). `buildDevopsShiftStart` (apps/server) adds two optional fields to
`msg.devops.card` (`packages/shared/src/devops/index.ts`), both filled only for a card with a repository:

```ts
projectPath: z.string().max(400).optional(),       // the project's sub folder in the card repository (brief.project.projectPath)
repairChecks: z.array(z.object({                   // what restart-check may run for this card
  name: z.string().max(60),
  kind: z.enum(['check', 'unit', 'pack']),
  suite: IntegrationSuiteSchema.optional(),        // absent for 'pack' (built in)
})).max(50).optional(),
```

`repairChecks` is built with the same functions as `checksBrief`: `checkSuites(integrationTestsOf(project),
card.repo_id)` (confirmed only) and `unitSuites(…)`, plus one `pack` entry named `ASSISTANT_PACK_CHECK_NAME`
(`assistant pack`). `assistantPackApplies(worktree, changed)` is a runner function, so the runner decides whether the
pack check applies: if it does not, the action answers `nothing`. DevOps cannot set these fields, because they come
from the server in the shift start. `repairCardOf` (`repair/rpc.ts`)
passes them into `RepairCard`.

**Framework extensions** (`apps/runner/src/devops/repair/`). Each one is small and optional, and the five landed
actions keep working unchanged:

1. `RepairAction` gets these optional members (`types.ts`):
   - `undoable?: { reason: string }`. When set, the generic `undo` refuses with the new rule `cannot_undo` and this text.
     The rule goes in `words.ts`. The refusal is audited as every refusal is. The service also leaves out `undoHint`
     from the report.
   - `backupExtra?(ctx, plan, dir): Promise<Record<string, unknown>>`. The service runs it right after `createBackup`.
     It writes action-owned data under `dir`, and its return value is saved as `manifest.extra`. If it throws, the
     service runs `restoreExtra` and returns refusal `backup_failed`, so nothing runs.
   - `restoreExtra?(ctx, manifest, dir): Promise<string[]>` (the differences left; empty means restored). Two callers
     run it **in addition to** `restoreBackup`: the service's automatic rollback, and `undo.apply` (with a check of the
     result in `undo.verify`).
   - `long?: { budgetMs: number }` (see items 3 and 4).
   - `busyExcept?(deps, params): Promise<string[]>`: holder ids the "shift works in the folder" rule must ignore
     (clear-stopped-shift only, section 10, A3).
2. `RepairManifest` gets `extra?: Record<string, unknown>` (`backup.ts`).
3. **Holds for long actions** (section 10, A5). The repo lock is clone-wide, and holding it for a 15-minute install
   would stall every shift start, merge and fetch in that clone. When an action is `long`, the service:
   - runs resolve, plan, `planRefusal`, `captureState`, `createBackup` and `backupExtra` under `withRepoLock` plus the
     worktree hold;
   - leaves the repo lock but **keeps the worktree hold** for `apply` and `verify`, rollback included.

   Shift start gets a bounded wait (`repairBusy`). After `ensureWorktree`, and before `holdWorktree`
   (`supervisor.ts` ~l.2670), it waits while `worktreeHolders(cwd)` has a `runner:repair:` hold. It polls every 2 s,
   up to `REPAIR_START_WAIT_MS` = 20 min, and writes one progress line ("a repair is running in this worktree;
   waiting"). If the hold is still there after that, the start is rejected with `worktree_failed` and the reason "a
   repair is still running in this worktree".
4. **Status and wait** (section 10, A6). The rpc is synchronous, and Node's fetch drops a response that takes longer
   than 300 s (the default headers timeout). So a `long` action is started in the background after its backup:
   - `devops.repair` answers `{ id, action, started: true, report: "<action> started; follow it with aom repair status --id <id> --wait 10" }`.
     This is a new rpc result type. The audit record is written once, at the end, as today.
   - A runner-level job map (`repair/jobs.ts`, not per shift) keeps the running promise and its final `RepairResult`.
     It also writes `<dataDir>/repairs/<id>/status.json`, so that a status call after a runner restart can say
     "interrupted".
   - New rpc `devops.repair.status` (add it to `RpcMethodSchema`, and allow it in a read-only scan) returns the result
     or `{ running: true, since }`. The CLI is `aom repair status --id <id> [--wait <minutes, max 10>]`. It polls every
     5 s with short rpc calls and prints the final report with the same exit code rule as `aom repair`.
   - When the DevOps shift ends, the job keeps running to its end. The worktree hold protects it, and the card comment
     is still posted (any error is caught).
   - The job is bounded by `long.budgetMs`. When the budget is over, the job's processes are aborted and the rollback
     runs.
5. `RepairDeps` gets `shifts?: ShiftControl`, injected by `supervisor.repairRpc`, with:
   - `stoppedShifts(cardRef)`;
   - `stopEvidence(shiftId)`;
   - `clearStopped(shiftId)`;
   - `runRepairCheck(input)`;
   - `installRunning(dir)`.

   `cardShiftActive` becomes `(cardRef, except?: ReadonlySet<string>) => boolean`. The supervisor filters on
   `a.msg.shiftId`.

**Reports** (section 10, A7). Every report is rendered as plain text into `RepairResult.report`, the framework's
free-text field: the local audit line has it in full, and the server `command` gets the first 2000 characters. The full
structured report is also stored as `manifest.extra.report` in the backup folder, which stays local:

```ts
ReinstallPackagesReport  { lockfiles: Array<{ path, sha256 }>, moved: Array<{ path, stray: boolean }>,
                           steps: Array<{ label, ms, ok }>, source: 'offline' | 'registry' }
ClearStoppedShiftReport  { shiftId, cardRef, cleared: string[], claim: 'released by the server within about two heartbeats' }
RestartCheckReport       { check, kind, headSha, status, summary, durationMs, logPath, restored: string[] }
```

**CLI** (`aom-cli.ts`, `REPAIR_USAGE` and `repairParamsOf`):
`aom repair reinstall-packages [--online]` ·
`aom repair clear-stopped-shift [--shift <id>]` ·
`aom repair restart-check --check <name>` ·
`aom repair status --id <id> [--wait <min>]` ·
`aom repair undo --id <id>` (from 597).

Also extend `aom devops --repair` with the same flags.

**Runner files (new):**
- `apps/runner/src/devops/repair/actions/reinstall-packages.ts`, `clear-stopped-shift.ts` and `restart-check.ts`,
  registered in `registry.ts`;
- `repair/jobs.ts` (long actions);
- `apps/runner/src/shifts/shift-procs.ts` (the liveness scan, 5.2.2).

**Runner files (changed):**
- `repair/types.ts`, `service.ts`, `backup.ts` (`extra`, install-backup retention), `actions/undo.ts`
  (`undoable`, `restoreExtra`), `words.ts`, `rpc.ts` (new card fields, `shifts` deps), `target.ts` (`busyExcept`);
- `shifts/supervisor.ts`: teardown extracted into `teardownShift`, `ShiftControl`, `repairBusy` wait at start,
  `runRepairCheck`;
- `adapters/sandbox-placeholders.ts`: `dropWorktreeHolder`;
- `shifts/card-barrier.ts`: `drop`;
- `devops/dependency-install.ts`: `frozen` flag, `installRunning(dir)` export;
- `shifts/orphans.ts`: shares the `/proc` reader with `shift-procs.ts`;
- `aom/aom-cli.ts`.

**Server (changed):** `buildDevopsShiftStart` (`projectPath`, `repairChecks`). No relay and no new message.

**Shared (changed):**
- action names, params and the request schema;
- the `devops.card` fields;
- `devops.repair.status` in `RpcMethodSchema`;
- the DevOps prompt (`prompt/devops.ts`): the three actions, one line each, with the refusals in plain words, plus
  `aom repair status`.

### 5.1 reinstall-packages

#### 5.1.1 Target and scope

- Only the card's worktree, as the framework resolves it.
- Install roots: the project folder (`card.projectPath`, normalized with `normalizeProjectPath`), plus
  `submoduleInstallDirs(worktree, filledSubmodules)`, which reuses the preparation's rule.
- Node stacks only in this card: pnpm, npm, yarn (classic and Berry) and bun. The tool is detected from the lockfile in
  each install root (`pnpm-lock.yaml`, `package-lock.json`/`npm-shrinkwrap.json`, `yarn.lock`, `bun.lock`/`bun.lockb`).
  Any other stack is refused with "reinstall-packages handles Node workspaces only". A later card can add other stacks
  through the same `stacks` hook.
- The action is `long: { budgetMs: 15 min }`.

#### 5.1.2 `plan` (checks before anything changes, on top of 597's refusals; no side effects, so it also serves `--dry-run`)

1. Every install root has a lockfile that git tracks and that is **unchanged against HEAD**
   (`git ls-files --error-unmatch` and `git diff --quiet HEAD -- <lockfile>`). Otherwise the action is refused: "the
   lockfile has uncommitted changes; reinstall-packages installs only the committed lockfile".
2. No other install runs in the worktree (`deps.shifts.installRunning(dir)`, exported from `dependency-install.ts`).
3. `<dataDir>/repairs` is on the same filesystem as the worktree (`stat().dev` equal). Otherwise the action is refused
   before anything moves: "the backup folder is on another disk; the installed packages cannot be kept for an undo".
4. Walk the worktree with `lstat` only, so symlinks are never followed. Skip `.git`, and never descend into a
   `node_modules`. Collect every entry named `node_modules`, whether a folder or a symlink. With more than 2000
   entries, the action is refused.
5. Every collected path is git-ignored and untracked (`git check-ignore -q`, `git ls-files`), and none is a secret path
   (`secretPathOf`). A tracked `node_modules` is never moved: the action is refused and names it.
6. The plan has `touches = { refs: [], head: false, index: false, worktreeFiles: false, files: <absolute lockfile paths> }`.
   The framework then backs up the lockfile bytes, and `undo` sees `changed_since` when a lockfile or HEAD changed.
   `data` holds the roots, the tool and its version, and the collected paths.

#### 5.1.3 Backup (`backupExtra`): the previous install state

- Install backups do **not** live inside `<dataDir>/repairs/<id>/`. They go in a sibling root,
  `<dataDir>/repair-installs/<id>/` (section 10, A2). The framework's 2 GB byte count and its `dirBytes` walk never
  see them.
- Each collected path is moved with `rename` into `<dataDir>/repair-installs/<id>/<relative path>`. A symlink moves as
  the link, not its target.
- `backupExtra` returns this, saved as `manifest.extra`:

```json
{ "installDir": "<dataDir>/repair-installs/<id>", "head": "<sha>", "tool": "pnpm", "toolVersion": "12.8.1",
  "lockfiles": [{ "path": "pnpm-lock.yaml", "sha256": "…" }],
  "moved": [{ "path": "node_modules", "symlink": false }, { "path": "core/node_modules", "symlink": false }] }
```

- If a rename fails partway, `backupExtra` moves back what it already moved and throws. The framework answers
  `backup_failed`, and nothing has changed.
- The framework writes the manifest. The audit record and the report are written at the end, as for every 597 action.
  The card's "audit before acting" requirement is met by the manifest, which is written before `apply` and holds who
  asked, the card, the action, the params, the before-state and `extra`.

#### 5.1.4 `apply`

1. The worktree is held by the framework for the whole act. The repo lock is not held (`long`, 5.0 item 3).
2. Install offline through `prepareWorktree`:
   - `installs: true`, no build, `extraDirs` from 5.1.1;
   - `launch` = `RunsManager.checkLaunch` (network `none`, `minimalHostEnv`);
   - `trustLockfile` from the runner config `prepTrustLockfile`;
   - `stacks`: a hook that returns one **frozen** step per root:
     - pnpm: `install --frozen-lockfile --offline`
     - npm: `ci --offline`
     - yarn classic: `install --frozen-lockfile --offline`
     - yarn Berry: `install --immutable` (with `YARN_ENABLE_OFFLINE_MODE=1` from `OFFLINE_ENV`)
     - bun: `install --frozen-lockfile`
   - `budgetMs`: 15 min.
3. If a step fails and `offlineInstallProblem(output)` names a package missing from the store:
   - without `online`, fail with that sentence plus "ask again with --online to fetch it from the allowed registries";
   - with `online`, run `runDependencyChange({ change: { tool, action: 'install', packages: [], frozen: true }, … })`.
     `planDependencyChange` gets a `frozen` flag that turns the install verb into the frozen form above, without
     `--offline`.
4. Any failure throws. The service then runs `restoreBackup` and `restoreExtra` (5.1.6).

#### 5.1.5 `verify` and the report

- Every lockfile's sha256 is equal to `extra.lockfiles`. The framework's `touches.files` fact check of the lockfile
  bytes gives the same answer.
- `stateDiff(before, captureState(...))` is empty: same HEAD, index and non-ignored content. So `git status` is
  unchanged.
- The report (in `plan.describe` and `manifest.extra.report`, written in `after`) has:
  - the folders that were moved aside, each with `stray: true` when the install did **not** recreate it (in the
    GWP-581 case: `core/node_modules` and `core/apps/web/node_modules`);
  - the steps with their durations;
  - the source;
  - "lockfile unchanged (sha256 …)".

#### 5.1.6 `restoreExtra` (automatic rollback and undo)

1. Move the current `node_modules` folders, the ones the new install made, into
   `<dataDir>/repair-installs/<id>/replaced-<ts>/`.
2. Rename the `moved` entries back into place.
3. Check that each path exists. Return what is missing.

Undo (`aom repair undo --id <id>`) uses the generic 597 checks: no shift in the folder, same card, not already undone,
and `changed_since` over HEAD, the index, the content and the lockfile bytes. On top of that, `restoreExtra` refuses
when `installDir` is gone ("the backup was pruned; run reinstall-packages again instead"). So when HEAD has moved
since the action, the undo is refused, because the old install belongs to another lockfile state.

#### 5.1.7 Retention of install backups

`<dataDir>/repair-installs/<id>/` is kept until the earliest of:
- 24 hours;
- the next successful `reinstall-packages` on the same worktree;
- the card worktree being removed.

`pruneBackups` gets this as one more rule, and it runs before every repair. The small manifest in `repairs/<id>/` stays
under the framework's 30-day rule. Once the install folder is gone, an undo answers "pruned", as described above.

### 5.2 clear-stopped-shift

#### 5.2.1 What counts as a stopped shift's leftover state

For a shift id `S` of the card, any of:

| Leftover | Where | Effect if left |
|---|---|---|
| `active` entry | `ShiftSupervisor.active` | the heartbeat keeps the card's claim and lease alive, so the card cannot start a new shift |
| persisted record | `<dataDir>/active-shifts/S.json` | resumed at the next runner restart |
| worktree hold | `worktreeUsers` (`sandbox-placeholders.ts`) | every repair action and the DevOps card fence treat the folder as in use |
| card barrier hold | `CardBarrier` | the next shift of the card waits 120 s |
| runner work for it | in-flight handoff checks or preparation (`checkAbort`, `prepAbort`) | check or install processes left running |
| credential | `s.credential` / IPC token | a token that still answers |

The action **never** touches:
- the worktree's files;
- the card branch or its commits;
- uncommitted work;
- the outbox;
- server records.

Leftover files are for `clean-stray-files` (597). The next shift's `dirtyAtStart` sees uncommitted work.

#### 5.2.2 "Stopped": the exact rule

`S` is stopped when **all** of these hold:

1. **No live process belongs to it.** `shiftProcessPids(S)` (new, `shifts/shift-procs.ts`) scans `/proc/*/environ`
   with the reader it shares with `orphans.ts`. It returns every process whose environment has `AOM_SHIFT_ID=S`, or
   whose `AOM_SHIFT_ENV_FILE` lies in `S`'s session-env dir, plus all their descendants. The list must be empty. `S`
   must also have no live delegates (the callers of `S` in `this.delegates`).
2. **Its session is over, and past a grace period:**
   - With a session: its event stream ended at least `STOP_GRACE_MS` = 2 min ago. The time is recorded when
     `streamEnded` resolves.
   - Without a session (the shift was stuck in preparation): it started more than `PREP_STUCK_MS` =
     `PREPARE_BUDGET_MS + BUILD_BUDGET_MS + 10 min` (30 min) ago.
   - Not in `active` (only a persisted record or a leaked hold is left): rule 1 is enough, because a shift resumed
     after a restart is in `active`.
3. **No report is in flight.** `reportState !== 'pending'`, `pendingReports` is empty, and the outbox holds no
   `shift.report` frame for `S`. If one is pending, the refusal says "its report is still waiting for the server".
4. **The platform can prove it.** `/proc` exists (Linux). On macOS and Windows the action is refused with "this
   workstation cannot prove the shift's processes are gone" (fail closed).

In every other case the shift counts as running, and the action is refused with a reason such as "shift S is still
running (pids …)" or "ended 40 s ago; wait 80 s".

#### 5.2.3 Further refusals (on top of 597's)

- Only card shifts can be cleared (`msg.kind === 'card'`). DevOps request shifts (including the caller), CEO,
  question, BA-task and release-prep shifts are refused.
- `S`'s card must be the request's card (`msg.brief.card.ref === card.ref`), and its project must be the card's
  project. Anything else is refused as `other_project`.
- **The "shift works in the folder" rule has one named exception** (section 10, A3). The landed checks are
  `resolveRepairTarget` and the service's in-lock re-check. Both read `otherHolders(worktree, 'runner:repair:')` and
  `deps.cardShiftActive(ref)`, with no way to make an exception. The stuck shift is in `active`, so without a change
  the action would always be refused. The fix:
  - the action's `busyExcept(deps, params)` returns `[S]` only after `deps.shifts.stopEvidence(S)` has shown `S` is
    stopped;
  - `resolveRepairTarget` and the service filter those ids out of `otherHolders` and pass them to
    `cardShiftActive(ref, except)`;
  - every other holder still refuses: another shift, a chat (`chat:*`), or a runner operation (`runner:*`, including a
    stuck runner operation of `S`).

  Every other action keeps the rule unchanged, because `busyExcept` is absent for them.
- Without `--shift`: if the runner holds no stopped shift for the card, the answer is `nothing` ("nothing to clear").
  If it holds more than one, the action is refused and lists the ids.

#### 5.2.4 `plan` and backup

- `plan` returns `touches` that are all empty, and `data` with `S` and the leftovers found (5.2.1). `planRefusal` has
  nothing to check, which is right: the action touches no file or ref of the worktree.
- `backupExtra` writes `<dataDir>/repairs/<id>/shift.json` (mode 0600). It never goes to the server. It holds:
  - `shiftId`, `cardRef`, `agentId`, `worktree`, `startedAt`, `streamEndedAt`, `reportState`, `stopReason` and
    `checksRunning`;
  - the leftover list;
  - a byte copy of `active-shifts/S.json`, if one exists.

  `active-shifts` is in the runner's private data, and `planRefusal` refuses private-data paths in `touches.files`
  (`sign_in`). So this copy is made by the action itself, and the path is never declared as a touched file.

#### 5.2.5 `apply`

1. Run `deps.shifts.clearStopped(S)`. It re-checks 5.2.2 at once and then clears, with no `await` between the check and
   the clear.
2. If `S` is in `active`:
   - abort `prepAbort`, `checkAbort` and `stopAbort`;
   - resolve any `pendingReports` with `claim lost: cleared by DevOps` (there are none, by rule 3);
   - set `s.cleared = true`;
   - run **`teardownShift(s)`**. This is the `finally` body of `handleStart`, moved unchanged into one idempotent
     method. A `s.tornDown` flag guards it, and both `finally` and the clear call it;
   - `forget(S)`.

   When the hung `run()` later returns, its `finally` finds `tornDown` set and does nothing. While `s.cleared` is set,
   `run()`'s end path sends no report and makes no autocommit.
3. If `S` is not in `active`:
   - remove `active-shifts/S.json`;
   - drop `S` from `worktreeUsers` (new `dropWorktreeHolder(cwd, S)`) and from the `CardBarrier` (new `drop(key, S)`).
4. `verify`: `S` is not in `activeShifts()`, has no persisted record and no hold.
5. The heartbeat no longer lists `S`, and the server releases the claim through its existing `runner_lost_shift` rule
   after two heartbeats (about 30 s). The report says so. The card then goes back to the queue.

This action is not `long`.

#### 5.2.6 Undo: not undoable (by design)

`undoable: { reason }`. The generic `undo` refuses with `cannot_undo`:

> clear-stopped-shift cannot be undone: the shift's processes were already gone, and restoring its record would only
> make the runner resume a shift the server has released, or bring back the hold that blocked the card. Nothing in the
> worktree or branch was changed; the card starts a new shift.

The framework audits this refusal. The backup is kept as evidence under the framework's 30-day retention. The AC allows
this ("where undo cannot apply, the design says so"): an undo would recreate the fault itself. **Decision D2.**

### 5.3 restart-check

#### 5.3.1 Which checks may be restarted

| Name DevOps gives | What runs | Source (`msg.devops.card.repairChecks`, built by the server) |
|---|---|---|
| a confirmed check of the card's repository (format, lint, typecheck, …) | the suite's `cmd` over the whole repository, as in a handoff | `checkSuites(integrationTestsOf(project), card.repo_id)` |
| a confirmed unit suite of the card's repository | its `handoffCmd`, narrowed to the card's changed files exactly as a builder's handoff (`handoffUnitRuns` + `narrowUnitRun`) | `unitSuites(…)` |
| `assistant pack` (also accepted: `assistant-pack`) | the generator's `--check`; `nothing` when `assistantPackApplies` is false | built in (`ASSISTANT_PACK_CHECK_NAME`) |

**Not restartable:** E2E and integration suites (they need services and a network), full regression runs, the
post-merge checks, CI (use `aom maintenance ci-rerun`), deploy checks, and guard tests on their own (they run inside
unit suites).

The name is matched case-insensitively and exactly, against `card.repairChecks`, inside the action's `plan`. An unknown
name, or a card without `repairChecks` (an older server), is **refused by the runner** with the rule `unknown_check`.
The refusal lists the valid names (AC3). The command always comes from the server's list and never from the request.

#### 5.3.2 `plan`, backup, `apply`

1. 597's refusals apply. In particular the action is refused while any shift works in the folder. So a check stuck in
   a *running* shift is out of reach, which is correct: that shift's own handoff budget bounds it. A check stuck in a
   shift whose agent has died is ended by `clear-stopped-shift` (5.2.5 aborts `checkAbort`).
2. `touches` are empty. Before `apply`, `backupExtra` records `{ head, status: statusLinesWithoutStubs(wt) }`.
3. The action is `long: { budgetMs: the suite's timeoutMin, capped at the project's handoff budget cap }`. The
   framework holds the worktree, not the repo lock. `apply` calls `deps.shifts.runRepairCheck(…)`, which is a
   supervisor wrapper around `runHandoffChecks`. The wrapper counts the run in `checksBusy()`, so that the post-merge
   unit run cannot overlap with it. It passes:
   - `suites: [suite]` (kind `check`), or `units: [suite]` (kind `unit`), or the pack check alone;
   - `worktree`, `headSha` = HEAD, and `changedPaths` from `computeCardDiff(wt, baseBranch)`;
   - `logDir: <dataDir>/repairs/<id>/logs/`;
   - `launch` = `runs.checkLaunch({ network: 'none', minimalHostEnv: true, … })`;
   - **no `cache`**, no `scope` (nothing deferred, so the true verdict is shown), and `timeoutRetry` off.
4. Afterwards, restore anything the check changed in the tree, with the same step as `prepareWorktree` step 4: tracked
   files with `git checkout HEAD -- …`, and new unignored files removed. List them in `restored`. A check never
   commits.
5. `verify`: HEAD is unchanged, and `stateDiff(before, now)` is empty. **A failing check is still a `done` repair**,
   because the verdict is the result. Only a changed tree or HEAD fails `verify`.
6. The report has the verdict, `status`, `summary`, `durationMs` and `logPath`:
   "re-ran `typecheck` at `1a2b3c4d`: passed (42 s)", or the summary if it failed. The framework posts it as the card
   comment (`deps.comment`). **The result is never written into `build_evidence` and never opens a gate.** The
   agent's next `aom handoff` runs its own checks.

#### 5.3.3 Undo: nothing to undo

The action has `undoable: { reason: 'restart-check changed nothing that needs undoing: the files a check wrote are restored before the report, and no cache, gate or branch changes.' }`.
The generic `undo` refuses with that text, and the refusal is audited. This is the case the AC names.

#### 5.3.4 Note on the "cached verdict" cases

GWP-121, GWP-282 and GWP-397 complained about a cached failing verdict **inside a live shift** after DevOps had fixed
`node_modules`. A repair action cannot reach that cache, by the framework's own rule. A separate small fix would clear a
shift's cached verdicts when a DevOps install finishes in its worktree. It was filed as a backlog suggestion and is not
part of this card.

### 5.4 Framework refusals, per action

| Refusal (597) | reinstall-packages | clear-stopped-shift | restart-check |
|---|---|---|---|
| A shift works in the folder | refused | refused, **except the target shift's own leftover hold** (5.2.3, `busyExcept`) | refused |
| Another project | worktree resolved from the request's own card only (`resolveRepairTarget`) | the target shift's card and project must match | the suite comes from the card's own `repairChecks` |
| Secret path | the worktree (`resolveRepairTarget`) and every moved path (`secretPathOf`) are checked; the walk never follows symlinks | the backup stays in the data dir and is never sent | the log dir is in the data dir; the check box masks secrets (as handoff checks do) |
| Sign-in | never reads or writes credential folders; offline by default; online only through `runDependencyChange` (real home masked) | revokes only `S`'s own shift token | the check sandbox has no credentials |
| Protected branch | `resolveRepairTarget` refuses a card on a protected branch; no ref is touched | no ref is touched | the same as reinstall-packages |
| No free shell | no command or path parameter | no command parameter | a name only; the command comes from the server's list |

## 6. How each acceptance criterion maps to the design and its tests

Every test is a unit test in `apps/runner/test/` unless it is marked (server) or (shared).

1. **GWP-581, double packages** (5.1).
   - `repair-reinstall-packages.test.ts` uses a fixture workspace:
     - root `node_modules/dup/index.d.ts` declares `export declare class Box { private v: string }`;
     - a stray `packages/a/node_modules/dup/index.d.ts` declares the same class;
     - `packages/a/src/x.ts` assigns across the two.

     `tsc --noEmit` then fails with TS2322 ("Two different types with this name exist"), the same failure class as
     React and lucide.
   - The test runs `runRepair` with a fake `stacks`/`launch`. Its install step recreates only the root `node_modules`
     from a template.
   - It asserts:
     - the typecheck fails before and passes after (the repository's own `tsc` runs on the fixture);
     - the lockfile is byte-identical (sha256);
     - the stray folder is reported `stray: true` and lies in `repair-installs/<id>/`;
     - `stateDiff` is empty.
   - More cases:
     - a failed install rolls back, and every folder is back;
     - an install that changes the lockfile is rolled back, and the action fails;
     - an uncommitted lockfile is refused, and so is a tracked `node_modules`;
     - a backup on another disk is refused, and so is another install running;
     - without `--online`, the offline-missing reason is given;
     - with `--online`, `runDependencyChange` is called with `frozen`;
     - with the `long` flow, the answer is `started`, and `devops.repair.status` gives the final result.
   - `dependency-install.test.ts`: `planDependencyChange` with `frozen` gives the frozen verb for each tool.
   - `repair-backup.test.ts`: install backups are pruned after 24 h or after the next reinstall of the same worktree,
     and are not counted against the framework's 2 GB.
2. **clear-stopped-shift** (5.2). `repair-clear-stopped-shift.test.ts`, with `shiftProcessPids` reading injected
   `/proc` data:
   - Dead-process fixture: the shift is cleared. Its `active` entry, persisted file, worktree hold and card barrier are
     gone, the credential is revoked, `checkAbort` fired, and `activeShifts()` no longer lists it.
   - Live-process fixture (a process with `AOM_SHIFT_ID=S`, or a child of one): refused, and nothing changed.
   - Also refused: inside the grace period, with a pending report or an outbox frame, for a non-card shift, for another
     card or project, when another holder has the folder (another shift, a chat, a `runner:*` op), and on a
     non-Linux system.
   - A case with only a leaked hold, and a case with only the persisted record, are both cleared.
   - `busyExcept` is not given to the other actions: an existing `shift_holds_worktree` test still passes.
   - `supervisor` test: a `run()` that resolves after the clear does not tear down twice and sends no report. The
     existing supervisor suite still passes after the `teardownShift` extraction.
3. **restart-check** (5.3). `repair-restart-check.test.ts` uses a fixture check that fails (`exit 1` with a finding) and
   passes once the fixture is fixed. It asserts:
   - the new result is reported with `headSha`, and the decision is `done` both for the failing and the passing run;
   - files the check wrote are restored;
   - no cache is used.

   It is refused for an unknown name (`unknown_check`, valid names listed), for a card without `repairChecks`, and
   when a shift is in the folder. (server) A `buildDevopsShiftStart` test checks that `repairChecks` lists the
   confirmed checks, the unit suites and the pack check of the card's repository, and no E2E or integration suites.
   Another test checks that nothing writes `build_evidence`.
4. **Backup and audit before acting, report, undo:**
   - for each action, the manifest (and `extra`) exists before `apply` runs, observed through the `apply` seam, and
     the audit line is written with the report;
   - the reinstall undo puts the moved folders back byte-identical (a marker file inside them). It is refused after
     HEAD moved (`changed_since`) and when the install folder was pruned;
   - the undos of clear-stopped-shift and restart-check give their fixed `cannot_undo` answers, and both are audited;
   - the report of an action that cannot be undone has no "Undo:" hint.
5. **Framework refusals** for all three: the 597 refusal cases (shift in folder, other project, secret path, sign-in
   path, protected branch) run for each new action name. The clear-stopped-shift exception for its own hold is tested
   on its own. A `repairBusy` test: a shift start waits while a `runner:repair:` hold is on its worktree, goes on once
   the hold is released, and is rejected when the wait limit is reached.
6. (shared) `devops-repair.test.ts`: the new names and params parse, unknown params are refused, `aom devops --repair`
   accepts the three actions, and the prompt lists them.
7. **Owner approval before build:** this report is handed to the owner (section 7).

The devbox check after the merge (test plan) is a manual QA step for the owner or tester. Break a GWP worktree install
with a nested `pnpm install` in `core/`. Then DevOps runs `aom repair reinstall-packages`, `aom repair status --id …
--wait 10` and `aom repair restart-check --check typecheck`.

## 7. Decisions for the owner (approval needed)

- **D1. The install backup is a move.** The previous `node_modules` folders are kept by moving them (same disk), not by
  copying them, into a separate install-backup folder. They are pruned after 24 h, or at the next reinstall of that
  worktree. After that, the undo is "reinstall again". *Recommended.*
- **D2. clear-stopped-shift cannot be undone** (reason in 5.2.6). It clears only what belongs to a dead process.
  *Recommended.*
- **D3. "Stopped" means:** no process carries the shift's id, 2 min have passed since the session ended (30 min for a
  shift stuck in preparation), and no report is in flight. Linux only; refused elsewhere. *Recommended.*
- **D4. Restartable checks** are the confirmed checks, the confirmed unit suites (narrowed as in a handoff) and the
  assistant pack check. Not E2E, integration, regression, post-merge or CI. *Recommended.*
- **D5. A restarted check's result is informational.** It goes on the card thread and in the audit, never into build
  evidence, and never passes a gate. *Recommended.*
- **D6. reinstall-packages is offline by default.** `--online` uses only the existing `aom devops install` path
  (registries only, script-free unless allowed). *Recommended.*
- **D7 (new, from the review against the landed framework). Long repairs run in the background.** `reinstall-packages`
  and `restart-check` hold only their own worktree, not the whole clone, while they work. DevOps follows them with
  `aom repair status`. A shift that starts in that worktree waits up to 20 min, and is then rejected.
  *Recommended.* The alternative, holding the clone lock, would stall every shift start and merge in the clone for up
  to 15 min.

## 8. Risks

- **The teardown refactor in `supervisor.ts`.** Moving the `finally` body into `teardownShift` touches the end of every
  shift. It must not change behaviour: keep the order of the steps exactly, and run the existing supervisor suite.
  This is the main reason the card is large.
- **Framework changes in GWP-597's service** (`long`, `busyExcept`, `backupExtra`/`restoreExtra`, `undoable`). The
  five landed actions use none of them, so their paths must stay byte-for-byte the same. Run the whole 597 test suite.
- **Clearing too early.** The grace period, the `/proc` scan of the whole process tree and the outbox check guard
  against it. The check and the clear happen with no `await` between them.
- **Disk.** Install backups hold full `node_modules` trees for up to 24 h, outside the framework's 2 GB cap.
- **pnpm versions.** `--offline` together with `--frozen-lockfile` works on pnpm 8 to 12. `OFFLINE_ENV` and
  `PNPM_NO_SWITCH_ENV` already keep the workstation's pnpm (lessons from GWP-552 and GWP-303).
- **A background job when the runner restarts.** A reinstall that is cut off midway leaves the moved folders in
  `repair-installs/<id>/`. At startup the runner finds `status.json` still `running`. It marks the job `interrupted`
  and runs `restoreExtra`. The audit then records `failed_rolled_back` or `failed`.

## 9. Assumptions about GWP-597: checked against the landed code (`cd003f052`)

| # | Assumption | Result | What the design does now |
|---|---|---|---|
| A1 | Registry with check/backup/act/undo hooks per action | **Did not hold.** The actions are `plan/apply/verify/after`. Backup, rollback and undo are generic and cover only refs, HEAD, the index and single files | Optional `backupExtra`/`restoreExtra`/`undoable` hooks on `RepairAction` (5.0 item 1) |
| A2 | Per-action backup folder with retention, plus undo | **Partly.** `<dataDir>/repairs/<id>`, 30 days / 2 GB, and `aom repair undo --id <id>` all exist. But one `node_modules` would blow the 2 GB cap, which prunes every older backup, and `dirBytes` would walk it at every repair | Install backups go in `<dataDir>/repair-installs/<id>` with their own 24 h / next-reinstall rule (5.1.7) |
| A3 | The in-folder refusal takes `exceptHolders` | **Did not hold.** `otherHolders` plus `cardShiftActive(ref)`, in two places, with no exception. A stuck shift in `active` would always refuse the clear | `busyExcept` hook, and `cardShiftActive(ref, except)` (5.2.3) |
| A4 | A server relay per call that can attach facts | **Did not hold.** `aom repair` is answered in-process by the runner, and the card facts come from `msg.devops.card` at DevOps shift start | The server adds `projectPath` and `repairChecks` to `msg.devops.card`. The runner resolves the name and refuses unknown ones (5.0, 5.3.1) |
| A5 | A shift start waits for a repair on its worktree | **Holds only through the clone-wide repo lock**, which the repair keeps for the whole act. A long action would stall the whole clone | `long` actions release the repo lock after backup. Bounded `repairBusy` wait at shift start (5.0 item 3, D7) |
| A6 | A status/wait for long actions | **Did not hold.** The rpc is synchronous (and fetch gives up after 300 s without a response) | Background job, `devops.repair.status`, and `aom repair status --id <id> [--wait <min>]` (5.0 item 4) |
| A7 | The audit carries action-specific before/after JSON | **Did not hold.** Only `{ head, refs, dirty }` plus the free-text report | Reports go into the free-text report. Structured copy kept in `manifest.extra.report`, local only (5.0) |

## 10. Revision note (review against the landed GWP-597)

What changed compared with the first version of this design, and why:

- **Action shape:** the actions are written as 597 `plan/apply/verify/after` modules in `repair/actions/`. The custom
  backup and undo go through three optional hooks, because the generic backup cannot hold folders and cannot reach
  private data paths (A1).
- **Install backup location and retention:** the backups moved out of the 2 GB-capped `repairs/` folder (A2).
- **Shift-in-folder exception:** clear-stopped-shift needs a framework hook (`busyExcept`), because the landed refusal
  runs before the action and has no exception list (A3).
- **restart-check name resolution:** it happens on the runner, against a check list the server puts in the DevOps
  shift start. There is no per-call relay. The card comment is the framework's own `deps.comment`, not a server post
  (A4).
- **Long actions:** they release the clone lock after the backup, run in the background, and are followed with
  `aom repair status`. Shift start waits on the worktree hold within a limit (A5, A6, new decision D7).
- **Reports:** they are text in the framework's report field, with the structured copy in the local manifest (A7).

Decisions D1 to D6 are unchanged in substance. D1 now names the separate install-backup folder.
