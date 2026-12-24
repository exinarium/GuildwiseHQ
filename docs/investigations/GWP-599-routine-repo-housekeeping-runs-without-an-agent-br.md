# GWP-599 Routine repository housekeeping without an agent: design

Status: design, past the design gate; built on this branch (runner, server and shared parts).
Target branch: development. Areas: apps/runner, apps/server, packages/shared.

## 1. The question

Branch sync and removal of finished cards' worktrees must run on their own in the runner: on a schedule and after a
card is finalized, on every project including GWP, with no DevOps agent shift and no person. Each run writes an audit
record. Anything unsafe (a sync conflict, a folder with unsaved work) is not forced. It becomes a DevOps request that
names the card, the branch and the reason.

## 2. What exists today (findings)

| Piece | Where | Runs without an agent? | Notes |
|---|---|---|---|
| Working-branch light sync (fetch, fast-forward only, never pushes) | `apps/runner/src/git/sync-service.ts` (`SyncService`, every 10 min) → `git/sync-branch.ts` `syncWorkingBranch` | **Yes** | Reports `repo.sync_status`. A diverged branch is only reported. No DevOps request, no audit. |
| Full git hygiene: pull/rebase/push of the working branch, stash unsaved edits, realign a rewritten remote, delete merged finished branches, remove finished cards' branches **and worktrees** | `apps/runner/src/devops/hygiene.ts` `runHygiene` → `branch-cleanup.ts` `cleanFinishedCards` (rules in `tidy-up-rules.ts`) | **No** | The code is already deterministic (no AI session), but its only caller is `ShiftSupervisor.runHygieneShift` (`shifts/supervisor.ts:5607`). That shift comes from a DevOps *request*: `requestHygiene` → `createDevOpsRequestIn`, which throws `no_devops_agent` when the workstation has no DevOps engineer. `fireDueHygiene` also filters on `HAS_DEVOPS`. A workstation or organization without a DevOps engineer never gets git hygiene. |
| Stale worktree sweep (cards the server says are not live) | `apps/runner/src/git/sweep.ts` `sweepWorktrees`; runner start + every `scratch.sweepIntervalHours`; also the `worktrees.sweep` command | **Yes** | Checks running shifts (`busyPaths`) and uncommitted files. It does **not** check unpushed or detached commits. `changedFiles()` returns `[]` when `git status` fails, so the check **fails open**. Then `removeWorktree` runs `git worktree remove --force` + `rm -rf`. |
| Worktree removal at finalize / cancel / project archive / BA finalize / full-suite end | server enqueues `worktree.remove` (`finalize.ts:1158`, `cards.ts:1180`, `projects.ts:1129`, `ba-finalize.ts:64`, `testing.ts:372`) → runner `removeWorktree` (`git/worktrees.ts:382`) | **Yes** | **No safety check at all**: `--force`, then `rm -rf`. A cancelled card's worktree that still has uncommitted edits is deleted. A detached worktree's commits are lost too, because its HEAD reflog goes with it (the GWP-492 / GWP-560 shape). |
| Conflict → DevOps request | `commands/conflict-attempts.ts` `hygieneConflictEvents`, called from `hygieneReportEvents` | n/a | Exists, but only on the result of a DevOps hygiene request (`req` row, `agentId`). |
| Shift holds | `adapters/sandbox-placeholders.ts` `holdWorktree` / `withWorktreeHeld` (registry `worktreeUsers`) | n/a | `withWorktreeHeld` *marks* a worktree as used by the runner. It does not *refuse*. No helper answers "does a shift hold this?". |
| PR state for cleanup | runner `changeState()` (`runner.ts:4494`) | n/a | Answered locally with the workstation's forge login. The shift RPC only forwards to it, so the routine path can call it directly. |
| App auth / identity for hygiene | server `devopsPostAs(pool, workstationId)` (`dispatcher/devops.ts:201`) → shift `postAs` → supervisor `devopsAppAuth` | n/a | `devopsPostAs` is per workstation and needs no agent, so it can go in a runner command payload. |
| Platform project | `runner-gateway/handlers.ts:2082` refuses `aom devops` from platform-project **shifts** | n/a | Does not affect server-created requests. GWP-596 (in build) lifts the refusal and adds a named platform guard. `platform-team/detectors.ts platformHousekeeping` handles bugs and grants, not git. Nothing to change there. |
| Audit | `devops/audit.ts` (`devops-audit.jsonl`, DevOps hook commands only) | n/a | No record of hygiene runs beyond the DevOps request thread. |

Conclusion: the git work and most safety rules exist. What is missing:
(a) a way to run them that is not a DevOps request;
(b) a finalize trigger;
(c) one removal guard that every removal path uses, including unpushed/detached commits and failing closed;
(d) structured "skipped and why" results;
(e) DevOps request or Desk creation for the skipped items, without a request row;
(f) an audit record per run.

## 3. Options compared

| | A. Server schedules, runner command `housekeeping.run` (recommended) | B. Runner timer, runner asks the server for the spec | C. Keep DevOps requests, auto-assign a "system" DevOps agent |
|---|---|---|---|
| Needs a DevOps agent | No | No | Pretends to have one (fake agent row, shift slot) |
| Spec (working branch, finished cards) | Built by the server (`hygieneSpecFor`, unchanged) and put in the payload | New query/answer message pair, like `worktrees.query` | Unchanged |
| Durable when the runner is offline | Yes (`runner_commands` queue) | Timer fires only while connected | Yes |
| Owner's cadence setting (`hygiene_interval_hours`) and UI | Reused as is | Must be mirrored to the runner | Reused |
| Finalize trigger | Server enqueues after the finalize commits | Server must push an event anyway | Server creates a request |
| Brief's "do not reuse ShiftSupervisor" | Met | Met | Violated |

**Recommendation: A.** It follows the existing `worktrees.sweep` / `repo.sync` command pattern (`command.result` → `apply…Result`). The runner stays the only authority on what is safe (server input only narrows, rule T1).

## 4. Design

### 4.1 Triggers

1. **Schedule** (server, `apps/server/src/commands/housekeeping.ts`, new): `fireDueHousekeeping(ctx)` runs from `Scheduler` next to `runHygiene` (same `config.hygieneSchedule` gate, same 15 s tick). Due workstations:
   - `status='active'`, `hygiene_interval_hours > 0`, at least one `workstation_repos` row;
   - `COALESCE(housekeeping_last_at, paired_at) + interval <= now`;
   - the runner announced capability `housekeeping.v1` in `hello.capabilities`.
   **No `HAS_DEVOPS` condition.** For each one: `enqueueRunnerCommand(ws, 'housekeeping.run', { runId, trigger:'schedule', spec, postAs })`, where `spec = hygieneSpecFor(..)` (unchanged) and `postAs = devopsPostAs(..)` (when it refuses, send `postAs: null`; the runner then leaves origin untouched for app repos, which fails closed exactly as today).
   Dedupe: skip when a `housekeeping.run` for the workstation is `pending`/`sent`.
2. **Card finalized** (server): after the transaction that sets the card `done` or `cancelled` commits, enqueue `housekeeping.run` with `trigger:'card_finalized'`, `cardId`, and the spec **filtered to that card's repository**. Do this in the post-commit step, like the existing `postMerge` in `finalize.ts`, so `hygieneSpecFor` already sees the new status. Call sites: `finalize.ts` (merge and PR), `cards.ts` cancel (`~1179`), `ba-finalize.ts:64`. The existing `worktree.remove` stays and is queued first, so it runs first; the routine run then deletes the finished branch and syncs the working branch the merge moved. Same dedupe, but a `card_finalized` run is **not** dropped when a scheduled one is pending: it is cheap and scoped.
3. **Runner-local timers stay**: `SyncService` (10 min, fast-forward only) and the worktree sweep. They now go through the same removal guard (4.3) and write the same audit (4.6).
4. **"Run hygiene now" and scheduled DevOps hygiene requests**:
   - "Run hygiene now" keeps creating the DevOps request when an engineer exists. This is unchanged and keeps `e2e/tests/hygiene.spec.ts` valid.
   - When there is no engineer, it now enqueues a `housekeeping.run` (`trigger:'manual'`) instead of the `no_devops_agent` conflict.
   - The **scheduled** DevOps hygiene request is still created where an engineer exists, but only for the container part. The new optional spec field `gitByRunner: true` (sent only to `housekeeping.v1` runners) makes `runHygieneShift` skip `runHygiene` and run only `hygieneContainers` / maintenance. Git work never runs twice on the schedule.
   - Older runners (no capability) keep today's path unchanged.

### 4.2 Runner: `housekeeping.run`

New module `apps/runner/src/devops/housekeeping.ts`, class `Housekeeping`, constructed in `runner.ts` next to `SyncService`. It is **not** part of `ShiftSupervisor`, and there is no shift, no `shift.started` and no slot.

```ts
export interface HousekeepingDeps {
  busyPaths: () => string[];          // supervisor.worktreePaths() + runs.worktreeDirs() + chat.worktreePaths()
  resumingPaths: () => string[];      // worktrees of persisted shifts about to resume (supervisor.persistedState())
  ledger: BranchLedger;               // the supervisor's ledger (expose a getter)
  repoRoots: () => readonly string[]; // config.repoRoots
  appAuthFor: (postAs: PostAsPlan | null) => HygieneDeps['appAuth'] | undefined; // same as supervisor.devopsAppAuth
  identity: () => Promise<{ name: string; email: string } | null>;               // resolveCommitIdentity(root, undefined)
  changeState: ChangeStateLookup;     // runner.changeState (local forge call)
  auditFile: string;                  // <data>/logs/housekeeping.jsonl
  log: Logger;
}
export async function run(p: HousekeepingRunPayload): Promise<HousekeepingResult>
```

Flow (single-flight: a second call while one runs joins it if same trigger/scope, else queues once):
1. `runHygiene(spec, [...busyPaths(), ...resumingPaths()], { ledger, repoRoots, changeState, appAuth, identity, signOff })` — the existing code, unchanged in behaviour except the structured skips (4.4) and the guard (4.3) inside `cleanFinishedCards`.
2. For `trigger !== 'card_finalized'`: `sweepWorktrees(...)` (the existing sweep, now guarded).
3. Build the `HousekeepingResult` (4.6), append it to the local audit file, return it as the command result. It never throws: an exception becomes `{ error }` plus a partial result.

The runner's `runCommand` gets `else if (command === 'housekeeping.run') done(true, await this.housekeeping.run(parse(payload)))`. Add `'housekeeping.v1'` to the hello capabilities.

Trap: `withRepoLock` is not known to be re-entrant. Do not wrap `hygieneRepo` in it unless you have checked that nothing inside (`withMergeRepo`, `moveBranchAt`, `removeWorktree`) takes the same lock. The guard re-checks under the lock that `removeWorktree` already takes.

### 4.3 One worktree-removal guard (the safety rules)

New `apps/runner/src/git/worktree-guard.ts`. It is shared with GWP-597 (repair actions): whichever card lands first owns the file, and the other reuses it.

```ts
export type RemovalRule =
  | 'held_by_shift' | 'uncommitted' | 'unpushed' | 'card_not_finished'
  | 'protected' | 'outside_roots' | 'status_unreadable' | 'origin_unreadable';
export async function worktreeRemovalRefusal(input: {
  path: string; roots: string[];
  busyPaths: Iterable<string>;              // running + resuming shifts
  cardFinished: boolean | 'unknown_card';   // server's word (finishedCards / liveOf / the command's origin)
  keepsBranch: boolean;                     // deleteBranch === false and the worktree is attached to that branch
  originTips?: Map<string, string | null>;  // ls-remote of this run; read once per clone when absent
  wb?: string | null; mainBranch?: string | null; cardRemoteBranch?: string | null;
}): Promise<null | { rule: RemovalRule; detail: string; needsPerson: boolean }>
```

Rules, checked in this order. The first refusal wins.

| # | Rule | Check | needsPerson |
|---|---|---|---|
| G0 | `outside_roots` | `confineAny(roots, path)` fails, or the path is the clone itself | no |
| G1 | `held_by_shift` | path (realpath) is in `busyPaths`, **or** `worktreeUsers` has a holder whose id does not start with `runner:` (new export `heldByShift(cwd)` in `sandbox-placeholders.ts`) | no (retried next run) |
| G2 | `card_not_finished` | `cardFinished === false` (the server says the card is live). `unknown_card` (no card has this path: a deleted card or removed project) passes G2 but must pass G3/G4. | no |
| G3 | `uncommitted` / `status_unreadable` | `statusLinesWithoutStubs(path)`: `!ok` → `status_unreadable` (**fail closed**; this replaces `changedFiles()`, which fails open); any line → `uncommitted` | yes / no |
| G4 | `unpushed` / `origin_unreadable` | `head = rev-parse HEAD` of the worktree (attached **or detached**). Safe when (a) `head` is an ancestor of origin's tip, as read by ls-remote in this run, of the working branch, the main branch or the card's remote branch; or (b) every commit of `head` not on origin is patch-equivalent in origin's working branch or main (`whereIsTheWork` logic, moved here); or (c) there is no remote and `head` is contained in the local working branch. Ancestry is read in the private repository (`withTrustedHistory`), never through the clone's `refs/remotes`. Origin cannot be read → `origin_unreadable` (fail closed, retried). Otherwise `unpushed`, listing up to 10 `sha subject`. | yes / no |
| G5 | `protected` | the worktree's branch fails `tidyUpRefusal` (working, main, protected, release, origin default branch) | no |

Notes:
- G4 deliberately applies even when the branch is kept. The card's rule is "never removed while it has unpushed work". A cancelled card with local-only commits therefore keeps its worktree, and DevOps gets one request (deduped, 4.5). Owner decision D1 below.
- The guard runs **inside** `removeWorktree`, after `withWorktreeHeld` + `withRepoLock` are taken, so the check and the delete are atomic with respect to worktree creation and other removals. `removeWorktree` gains `guard?: Omit<GuardInput,'path'|'roots'>` and returns `{ removed:false, refused:{rule,detail,needsPerson} }` instead of deleting. `--force` and `rm -rf` are only reached after the guard passed. They stay for registered-but-locked worktrees and leftover submodule folders.
- Callers that must pass a guard: `cleanFinishedCards` (replaces its ad-hoc `busy.has` + non-force `git worktree remove`), `sweepWorktrees` (both card and run-env folders; orphan non-git folders keep the existing idle-age rule and skip G3/G4, because there is no git), and the `worktree.remove` command handler in `runner.ts`. For `worktree.remove`, the server's command implies `cardFinished:true`, except `projects.ts` archive and `testing.ts`, which also pass `true`; the guard's G1, G3 and G4 still apply. Trap: the full-suite throwaway worktree (`testing.ts`, `deleteBranch:true`) has no commits of its own, so G4 passes. Test output that is not git-ignored makes G3 refuse. That is the correct, safe outcome; the request says so.
- `agent.wipe`, `run.stop` and other paths that do not remove card worktrees are out of scope.

### 4.4 Structured skips (shared schema)

`packages/shared/src/hygiene/index.ts`:
- `HygieneTrigger` += `'card_finalized'`.
- `HygieneSpecSchema` += `gitByRunner: z.boolean().optional()` and `focusCardId: z.uuid().optional()`.
- `HygieneRepoResultSchema` += `skipped: z.array(HousekeepingSkipSchema).max(200).default([])` with
  `HousekeepingSkipSchema = { kind: 'worktree'|'branch'|'sync', cardId?, ref?, branch?, path?, rule: RemovalRule | 'sync_conflict' | 'sync_diverged' | 'pr_open' | 'pr_declined_unmerged' | 'not_runner_branch' | 'deferred_shift_running' | 'error', detail: string.max(400), needsPerson: boolean }`.
- New `WorktreeSweepResult.refused` entries with the same skip shape. Keep `dirty` for the existing E2E AC4 and server code.
- New `HousekeepingResultSchema = { runId, trigger, cardId?, startedAt, finishedAt, report: HygieneReportSchema, sweep?: WorktreeSweepResultSchema, error? }`.
- Command `housekeeping.run` in `CommandPayloadSchemas`: `{ runId: uuid, trigger, cardId?, spec: HygieneSpecSchema, postAs: PostAsPlanSchema.nullable() }`.

In `branch-cleanup.ts` / `hygiene.ts`, every `notes.push('… kept: …')` and every `continue` that silently skips (`busy.has(...)`, `else if (wt) continue`, `prState==='open'`) also pushes a structured skip. The text notes stay for the summary. A working-branch `conflict` problem → `skipped {kind:'sync', rule:'sync_conflict', needsPerson:true}`.

### 4.5 Server: applying the result, DevOps requests for the unsafe items

`runner-gateway/handlers.ts` `command.result` branch for `housekeeping.run`: `completeCommand` (terminal, never retried blindly), then `applyHousekeepingResult(ctx, workstationId, payload, ok, result)` in `commands/housekeeping.ts`:
1. **Audit event** `HousekeepingRan`: one per organization whose repositories are in the run, so each tenant sees only its own repos, on the workstation stream, `scope: orgScope(org)`. Payload: `runId, workstationId, trigger, cardId?, startedAt, finishedAt, repos:[{repoId, synced: actions[], removed: cleaned[] + removed worktrees, skipped: skipped[]}]`, cut to schema limits. A projection writes the table `housekeeping_runs` (migration: `id uuid pk = runId, workstation_id, org_id, trigger, card_id null, started_at, finished_at, data jsonb`, index `(workstation_id, finished_at desc)`) and sets `workstations.housekeeping_last_at` (new column, same migration).
2. **Reuse the hygiene side effects.** Refactor `hygieneReportEvents(ctx, tx, req, agentId, report)` to take a source instead of a request row: `{ workstationId, orgId, requestId: string|null, agentId: string|null, origin: string|null }`. `hygieneConflictEvents` reads `req.workstation_id / req.org_id / req.origin` → the same source. The DevOps path passes its request, and the routine path passes `requestId:null, agentId:null`. `askerOf` already falls back to the system when there is no agent. The working-branch question, saved-work notice, NOT PUSHED item, branch-cleanup notice, rewritten notice and conflict → DevOps request all then work unchanged. Container helpers are not called, because the routine report has no `containers`.
   - On the routine path (`origin:'housekeeping'`) the conflict request is created with `strictOrg: true`, so on a shared workstation one organization's conflict never goes to another organization's engineer. `no_devops_agent` → one pinned Desk escalation (`conflict_unresolved`, `subjectKey housekeeping_conflict:<repoId>`, not repeated while it is open) instead of an error. The DevOps hygiene path is unchanged.
3. **DevOps request for each `needsPerson` skip** that is not already handled by step 2 (`sync_conflict` is handled there): `createDevOpsRequestIn(ctx, tx, { workstationId, orgId: project.org_id, strictOrg: true, cardId, origin: 'housekeeping', context: { repoId, projectId, localPath, branch, path, rule }, requestedBy: { kind:'system', name:'Repository housekeeping' }, summary })`.
   - Add `'housekeeping'` to `DevOpsRequestOrigin`.
   - Example summary: "Card GWP-123's worktree at <path> (branch <b>) was not removed: it has 2 commits that are not on origin (<sha subj>, …). Nothing was deleted. Push or save the work, or tell the owner it can go; the next routine run removes the worktree once it is clean and pushed."
   - **Dedupe**: no new request when one with `origin='housekeeping'` and the same `context->>'repoId'`, `path|branch` and `rule` is open (`queued/running/needs_approval`), or was closed in the last 24 h.
   - `no_devops_agent` (no engineer for that organization on this workstation) → **fallback Desk item** instead: `kind:'alert'`, `subkind: DESK_SUBKIND.housekeepingSkipped` (new), pinned, `subjectKey: housekeeping:<repoId>:<rule>:<path|branch>` (dedupe via `anyItemForSubject`), `affectedCardIds:[cardId]`, same text. The criterion "DevOps request created" holds wherever an engineer exists. Where none exists, a person still sees it. Owner decision D2.
   - Platform project (GWP): the request is created like any other. The platform guard that GWP-596 names applies when it is worked. Until GWP-596 merges, nothing here depends on it, because the current refusal is only on shift RPCs.
4. `card_finalized` runs: a line on the card thread ("Housekeeping after finalize: worktree removed, branch X deleted" or "…kept: <reason>; DevOps asked") via `cardMessage`.
5. `ok:false` or `error` → a `HousekeepingRan` event with `error` and nothing else. The next scheduled run retries. The same happens when the server cannot apply a result (its transaction rolled back): the run is recorded with that error, so `housekeeping_last_at` moves on and the scheduler does not queue a new run on every tick. Three consecutive errors on a workstation → one Desk alert (`subjectKey housekeeping_failing:<ws>`).

`requestHygiene` / `fireDueHygiene`: set `spec.gitByRunner = true` when the workstation's runner has `housekeeping.v1` (read the capability as the dispatcher does for other capabilities). `runHygieneNow`: with no engineer and the capability → enqueue `housekeeping.run` `trigger:'manual'` and answer `{ requestId: runId, alreadyRunning }`. Keep the response shape; the web shows "Hygiene run requested".

### 4.6 Audit record (every run)

- **Runner, local**: one JSON line per run in `<data>/logs/housekeeping.jsonl` (mode 0600, rotate at 5 MB to `.1`). Fields: `runId, trigger, cardId?, startedAt, finishedAt, repos[{repoId, localPath (home masked), synced[], removed[{kind,branch|path,reason}], skipped[], commands[]}], sweep{removed, refused}`. Text goes through `safeSyncText` (secrets masked, home as `~`).
  - The local timers write a line too, with `runId` = a fresh uuidv7 and `trigger:'local_sweep'` / `'local_sync'`. `SyncService` writes only when it changed something or refused (`updated`, `diverged`, `dirty`, `busy`), so the 10-minute no-op checks do not flood the file.
  - Local runs (no `runId` from the server) are also sent to the server as a `housekeeping.report` runner message (inbox-acked, so it survives a disconnect via the outbox) and land in the same `HousekeepingRan` event and table.
- **Server**: the `HousekeepingRan` event + `housekeeping_runs` table above. It has no UI in this card; a read endpoint or UI is a follow-up (D4).

### 4.7 What "sync branches" covers (scope)

- **Working branch**: everything `hygieneRepo` does today, now on the routine path: fetch, fast-forward, the trusted rebase in the private repository when diverged, a Rule-A push, a rewritten-remote realign with local commits stashed, and saved-work stashing of the clone's own uncommitted edits. A true conflict is never forced: it becomes `problem:'conflict'` → `hygieneConflictEvents` → a DevOps request (attempt 1..N), then a Desk escalation.
- **Finished cards' branches**: deleted locally and on origin by `cleanFinishedCards` (rules T1 unchanged; ledger; PR state from the local `changeState`).
- **Live cards' branches**: **not touched by the routine run** (recommended, D3). Their base is merged by the card's own shift (`aom git merge-main`, `rebaseOntoBase` at the runner's finalize). Moving a live card branch from the outside races the builder. A card branch that points to an older copy (GWP-560) is a named repair action in GWP-597, not routine.

### 4.8 Guards (constraints)

- Never a protected branch: `NEVER_TIDY` / `tidyUpRefusal` (unchanged) and guard G5. Never a push with force; Rule A (unchanged).
- Never another project: only clones in `spec.repos` (the server's `workstation_repos`), each checked with `insideRepoRoots` and `devopsWrittenFolderOf` (already in `hygieneRepo`). Worktree removal is confined to `paths.worktrees` (`confineAny`).
- Never a sign-in or a secret: no credential files are read. App auth goes through the existing `shiftCredentials(postAs)` path. Secret-looking files are skipped by saved-work. Audit text is masked.
- **Platform guard** (named for this card): the routine run never runs git in the runner's data dir, its release bundle, vault clones, merge/private repositories or another tenant's clone. These are exactly the paths outside `repoRoots`, or inside `devopsWrittenFolderOf`, that `hygieneRepo` and the guard's G0 already refuse.

## 5. Files to change

| File | Change |
|---|---|
| `packages/shared/src/hygiene/index.ts` | trigger `card_finalized`; spec `gitByRunner`, `focusCardId`; `HousekeepingSkipSchema`; `skipped` on the repo result; `HousekeepingResultSchema` |
| `packages/shared/src/protocol/runner.ts` | command `housekeeping.run` + payload schema; message `housekeeping.report`; capability constant `HOUSEKEEPING_CAPABILITY='housekeeping.v1'`; `WorktreeSweepResult.refused` |
| `packages/shared` events / DESK_SUBKIND / DevOpsRequestOrigin | `HousekeepingRan` event; `housekeepingSkipped` subkind; origin `housekeeping` |
| `apps/runner/src/git/worktree-guard.ts` (new) | the guard (4.3) |
| `apps/runner/src/adapters/sandbox-placeholders.ts` | `heldByShift(cwd)` (holders not prefixed `runner:`) |
| `apps/runner/src/git/worktrees.ts` | `removeWorktree` runs the guard under its locks; `refused` in the result |
| `apps/runner/src/git/sweep.ts` | guard instead of `changedFiles` (fail closed); `refused[]` |
| `apps/runner/src/devops/branch-cleanup.ts` | guard before the worktree remove; structured skips; `whereIsTheWork` moves into or is shared with the guard |
| `apps/runner/src/devops/hygiene.ts` | collect `skipped` (conflict, deferred, cleanup skips) |
| `apps/runner/src/devops/housekeeping.ts` (new) | `Housekeeping.run`, local audit file |
| `apps/runner/src/git/sync-service.ts` | audit line on change/refusal |
| `apps/runner/src/shifts/supervisor.ts` | `runHygieneShift` skips `runHygiene` when `spec.gitByRunner`; expose `ledger` and `devopsAppAuth` for reuse |
| `apps/runner/src/runner.ts` | construct `Housekeeping`; `housekeeping.run` in `runCommand`; `worktree.remove` passes the guard input; capability in hello; send `housekeeping.report` for local runs |
| `apps/server/src/commands/housekeeping.ts` (new) | `fireDueHousekeeping`, `enqueueHousekeepingAfterFinalize`, `applyHousekeepingResult`, request/Desk creation with dedupe |
| `apps/server/src/commands/hygiene.ts` | `hygieneReportEvents` / `hygieneConflictEvents` take a source; `gitByRunner`; `runHygieneNow` fallback |
| `apps/server/src/commands/conflict-attempts.ts` | source instead of `req` row |
| `apps/server/src/commands/finalize.ts`, `cards.ts`, `ba-finalize.ts` | post-commit `enqueueHousekeepingAfterFinalize` |
| `apps/server/src/scheduler/scheduler.ts` | call `fireDueHousekeeping` |
| `apps/server/src/runner-gateway/handlers.ts` | `command.result` for `housekeeping.run`; `housekeeping.report` message |
| `apps/server` migration + projection | `housekeeping_runs`, `workstations.housekeeping_last_at` |

## 6. Acceptance criteria → design → tests

| AC | Design | Tests (builder: runner unit tests on temporary repos; server unit tests with the test DB) |
|---|---|---|
| 1. With no DevOps agent, syncs branches and removes finished worktrees on schedule and after finalize, on GWP and others | 4.1 (no `HAS_DEVOPS`), 4.2 | runner `housekeeping.test.ts`: (a) a scheduled run on a temp clone whose working branch is behind origin → fast-forwarded, audit line written; (b) a done card's clean, merged worktree and branch → removed. Server `housekeeping.test.ts`: (c) `fireDueHousekeeping` enqueues `housekeeping.run` for a workstation **with no DevOps agent** and for a platform-project repo; (d) **trigger after finalize**: finalizing a card enqueues `housekeeping.run` with `trigger:'card_finalized'`, scoped to the card's repo, after `worktree.remove` |
| 2. Never removed while held / uncommitted or unpushed / card not finished; one test per rule | 4.3 G1–G4 | `worktree-guard.test.ts`, one test each: held by a running shift (`holdWorktree`), held by a resuming shift, uncommitted (modified + untracked), `git status` failing → refused (fail closed), unpushed commits on an attached branch, **detached HEAD with a commit on no branch** (the GWP-492/560 shape), origin unreadable → refused, card live → refused, plus a pass case. One test per caller showing the guard is used: `cleanFinishedCards`, `sweepWorktrees`, the `worktree.remove` command (a dirty cancelled card's worktree is **kept**, which is a regression test for today's `--force`). |
| 3. Sync conflict or unsafe removal → DevOps request with card, branch, reason | 4.4, 4.5 | runner: a diverged working branch whose rebase conflicts → `skipped sync_conflict`, nothing moved. Server: `applyHousekeepingResult` with a `sync_conflict` → a conflict DevOps request (the existing attempt text); with `unpushed` → a DevOps request `origin='housekeeping'` whose summary names card ref, branch and reason; the same skip again → no second request (dedupe); no engineer → a Desk item with the same text |
| 4. Every run writes an audit record (synced, removed, skipped and why) | 4.6 | runner: JSONL line with synced/removed/skipped and masked text; a run that throws still writes a line with `error`. Server: `HousekeepingRan` → a `housekeeping_runs` row per organization; a local sweep's `housekeeping.report` → a row |
| 5. Owner approved before the build | this report | n/a: the build waits for approval |

Regression checks the builder must run: the existing runner files `hygiene*.test.ts`, `branch-cleanup*.test.ts`, `sweep*.test.ts`, `sync-branch*.test.ts`, `worktrees*.test.ts`, `merged.test.ts`, `pushable-tips.test.ts`, `conflict-ff.test.ts`; server `hygiene*.test.ts`, `conflict-attempts*`, `devops-queue.test.ts`. The E2E `hygiene.spec.ts` stays valid because the manual DevOps path is unchanged. A new E2E for the routine path is the tester's normal work. Devbox check after merge (from the card): finish a GWP test card, and its worktree is removed with no DevOps shift; `housekeeping_runs` has the row.

## 7. Risks

- **Behaviour change in `worktree.remove`**: today it is forced; after this change, a dirty or unpushed cancelled card keeps its folder and DevOps (or the Desk) is asked once. This is safer, but noisier at first. The dedupe and the 24 h quiet window keep it to one item per folder.
- **G4 needs origin**: with origin unreachable, no worktree is removed in that run (fail closed, retried). Offline workstations keep folders longer.
- **Double work**: the scheduled DevOps hygiene request must honour `gitByRunner`. A runner without the capability never gets the flag.
- **Shared files with GWP-597** (`branch-cleanup.ts`, `tidy-up-rules.ts`, the guard): build them one after the other or rebase. The guard module is meant to be the one GWP-597's "refused while a shift works in that folder" uses.
- **Projection timing**: build the finalize spec after the commit (post-commit step), never inside the finalize transaction.
- Size: large (shared, runner, server and a migration; roughly 600–900 changed lines with tests).

## 8. Decisions for the owner (with recommendations)

- **D1** Unpushed rule for kept branches: refuse removal of any worktree whose HEAD has commits not on origin, even when the local branch is kept (**recommended**, literal AC); or allow it when the kept branch holds the commits (fewer requests, but detached HEADs are still refused).
- **D2** No DevOps engineer for that organization on the workstation: Desk item instead of a DevOps request (**recommended**); or create nothing and only audit.
- **D3** Live card branches are not synced by the routine run (**recommended**). The alternative is to merge the base into idle card branches routinely, which races builders.
- **D4** The audit is visible on the server as a table and events only; a "Housekeeping" tab on the Workstations page is a follow-up card (**recommended**).
- **D5** The container scan stays in the DevOps hygiene request for now (`gitByRunner`). Moving it to the routine path too, so that hygiene needs no agent at all, is a follow-up (**recommended**).
