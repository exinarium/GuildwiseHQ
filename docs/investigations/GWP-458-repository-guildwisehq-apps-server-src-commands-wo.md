# GWP-458: check the environment again when an empty repository gets its first branch

## Question

When a project's environment check fails because a repository is empty, nothing re-runs the check once the repository gets its first commit, unless the platform made that commit itself. On 2026-12-20 guildwise-agents got a commit pushed from outside, and the runner's sync reported `main` with state `updated`. Even so, every GWP card waited until the owner pressed "Check again". Where should the server notice the change from "empty" to "has a branch", and how should it re-run the check without duplicates?

## Findings

### How "empty" is recorded today

- The runner's `env.ensure` (apps/runner/src/toolchain/ensure.ts:595-620) lists in `report.emptyRepos` each repository that has **no commit in the clone and none on origin**.
- `applyEnvEnsureResult` (workstation-setup.ts:400) then calls `syncEmptyRepoNotices` (510). That function opens one `DESK_SUBKIND.repoEmpty` desk item for each project and repository (`emptyRepoNoticeEvents`, 464; it adds nothing while one is open) and resolves the items for this workstation whose repository is not empty any more. The item's `data` holds `{ projectId, repoId, workstationId, branch }`.
- A refused shift (`shifts.ts` `branchProblemEvents`, 1985, `emptyRepository`) opens the same item and asks for the environment again.
- `repo_sync_status` keeps **no** was-empty flag. The open `repoEmpty` desk item is the only lasting record that a repository is empty.

### What the sync reports for an empty repository and for its first commit

The runner's `syncWorkingBranchUnlocked` (apps/runner/src/git/sync-branch.ts):

- On an empty repository, origin has no branch, so the result is `state: 'error'` with reason `origin-missing-branch` (or `fetch-failed` when origin cannot be read).
- After the first push, origin has the branch. The runner creates the local branch and reports `state: 'updated'` ("created main from origin/main"). This is the 2026-12-20 case.
- Every state except `error` and `no_remote` is returned only **after** origin's tip of the working branch was found: `synced`, `updated`, `behind`, `ahead`, `diverged`, `dirty`, `busy`, and the read-only `missing_branch`. So `state ∉ {error, no_remote}` means "the working branch exists on origin".
- The `created: true` flag is dropped by `toRepoSyncStatus` and is not in `RepoSyncStatusSchema`. Planning asked whether the runner says "empty" itself: it does not, and no protocol change is needed.
- Sync targets are keyed by `repoId` (one `project_repos` row). When several projects use the same remote, the runner reports each row separately.

### What "Check again" does

`recheckEnvironment` (projects.ts:1315) does three things:

1. It queues missing `repo.clone` commands.
2. It calls `recheckProjectEnvironment(ctx, projectId)` (workstation-setup.ts:706). That function opens its own `withAppendTx`, calls `environmentRequestEvents(..., 'manual')` for every `projectWorkstations` row and appends the events.
3. It calls `deliver`.

`environmentRequestEvents` checks `bootstrapHoldsEnvironment` **only** for `repo_cloned` and `repo_found`, so a `manual` request skips it.

### Why the 2026-12-20 case stalled

`applyRepoSyncStatus` (repo-sync.ts:22) only upserts `repo_sync_status` and asks for release facts. It never looks at the empty-repository item. The item is resolved only by a new `env.ensure` result, and only a click (or the platform's own initial commit) requests one.

### Transaction and locking

`withAppendTx` takes a global advisory lock (`db/tx.ts:50`). Desk projections are applied inside the same transaction (the existing code reads `desk_items` after appending in the same tx, as in `syncEnvironmentNotice`). Two sync reports that arrive at the same time are therefore serialized: the second one sees the item already resolved.

## Options

| | Transition marker | Pros | Cons |
|---|---|---|---|
| A (recommended) | The open `repoEmpty` desk item, plus a sync state that proves origin has the branch | No migration. Matches the existing "one item per repository" rule. Resolving the item in the same tx makes repeats no-ops. Only the first branch triggers, because a non-empty repository has no open item. | Depends on the item existing. A bootstrap project never gets one, which is fine because it must not be re-checked anyway. |
| B | A new `was_empty` column on `repo_sync_status`, or comparing the previous `state`/`reason` with the new one | Independent of the desk | Needs a migration. The previous state is per workstation, so a first report from a new workstation is ambiguous. `origin-missing-branch` can also mean a wrong branch name, not an empty repository, which would cause false re-checks. |
| C | Re-check on every `updated` | Trivial | Breaks AC 5 (no re-check on ordinary updates) and floods `env.ensure`. |

**Recommendation: option A.**

## Design

### 1. workstation-setup.ts: share the re-check, add the first-branch step

a) Split `recheckProjectEnvironment` so its body can run inside a caller's transaction. Its behaviour stays the same:

```ts
/** The events of "Check again" for one project, inside the caller's transaction. */
async function recheckEnvironmentEvents(
  ctx: Ctx, tx: Tx, projectId: string, workstationId?: string,
): Promise<{ events: AppendInput[]; workstationIds: string[] }> {
  const stations = (await projectWorkstations(tx, projectId)).filter((w) => !workstationId || w.id === workstationId);
  const events: AppendInput[] = [];
  const workstationIds: string[] = [];
  for (const w of stations) {
    const e = await environmentRequestEvents(ctx, tx, projectId, w.id, 'manual');
    if (e.length) { events.push(...e); workstationIds.push(w.id); }
  }
  return { events, workstationIds };
}

export async function recheckProjectEnvironment(ctx, projectId, workstationId?) {
  let n = 0;
  await withAppendTx(ctx.pool, async (tx) => {
    const { events } = await recheckEnvironmentEvents(ctx, tx, projectId, workstationId);
    n = events.length;
    if (events.length) await ctx.store.append(events, { tx });
  });
  return n;
}
```

b) A new exported function. It runs in the caller's tx, finds the open empty-repository items for this remote, resolves them and re-checks each affected project once:

```ts
/**
 * GWP-458: a sync found the working branch on origin. Each open "no commits yet" item of a repository with the same
 * remote is resolved, and each of those projects gets its environment checked again (once, as with "Check again").
 * Nothing when no such item is open (a repository that was never empty, or a repeated report).
 */
export async function firstBranchEvents(
  ctx: Ctx, tx: Tx, repoId: string, branch: string,
): Promise<{ events: AppendInput[]; workstationIds: string[] }> {
  const items = await rows(tx,
    `SELECT d.id, d.project_id FROM desk_items d
       JOIN project_repos pr ON pr.id::text = d.data->>'repoId' AND pr.removed_at IS NULL
       JOIN project_repos me ON me.id = $2 AND me.remote_url_normalized = pr.remote_url_normalized
      WHERE d.subkind = $1 AND d.status = 'open'
      ORDER BY d.created_at`,
    [DESK_SUBKIND.repoEmpty, repoId]);
  if (items.length === 0) return { events: [], workstationIds: [] };
  const events: AppendInput[] = [];
  const ws = new Set<string>();
  const projects = new Map<string, Row>();
  for (const it of items) {
    const project = projects.get(it.project_id)
      ?? await one(tx, 'SELECT id, org_id, status FROM projects WHERE id=$1', [it.project_id]);
    if (!project) continue;
    projects.set(project.id, project);
    events.push(resolveDeskItem(project, it.id, `The repository has its first commit now (${branch}).`));
  }
  for (const project of projects.values()) {
    if (project.status !== 'active') continue;
    if (await bootstrapHoldsEnvironment(tx, project.id)) continue; // same rule as repo_cloned/repo_found
    const r = await recheckEnvironmentEvents(ctx, tx, project.id);
    events.push(...r.events);
    for (const id of r.workstationIds) ws.add(id);
  }
  return { events, workstationIds: [...ws] };
}
```

Notes:

- `desk_items.project_id` (uuid, migration 0200_desk.sql) is already used by `emptyRepoNoticeEvents`.
- The item is resolved even for a bootstrap-held or inactive project, because the repository is no longer empty. Only the re-check is skipped.
- `environmentRequestEvents` already skips workstations without a clone or a key, and inactive projects. No extra filter is needed.
- Use reason `'manual'`, exactly as "Check again" does, so the events and the runner command are the same. Do not add a new reason to the shared event schema.

### 2. repo-sync.ts: detect the transition in `applyRepoSyncStatus`

```ts
/** States the runner reports only after it found the working branch on origin. */
const BRANCH_ON_ORIGIN = (s: RepoSyncStatus) => s.state !== 'error' && s.state !== 'no_remote';
```

Flow:

1. Parse and check that the repository exists (unchanged).
2. Cheap pre-check, outside any lock. Only when `BRANCH_ON_ORIGIN(s)`, run
   `SELECT 1 FROM desk_items d JOIN project_repos pr ON pr.id::text = d.data->>'repoId' JOIN project_repos me ON me.id=$2 AND me.remote_url_normalized = pr.remote_url_normalized WHERE d.subkind=$1 AND d.status='open' LIMIT 1`.
3. If the pre-check finds nothing, take the common path: the plain upsert exactly as today. This avoids the global append lock on every periodic heartbeat.
4. If it finds an item, run `withAppendTx`. Inside it: the same upsert (move the SQL into a `writeSyncStatus(db, workstationId, s)` helper so both paths share it), then `firstBranchEvents(ctx, tx, s.repoId, s.workingBranch)`, then `ctx.store.append(events, { tx })` when there are any. `firstBranchEvents` reads again under the lock, so this check is the one that counts. A concurrent duplicate finds the item resolved and adds nothing.
5. After the tx commits, when `workstationIds.length`: call `deliver(ctx, workstationIds)` and `ctx.services.dispatcher.trigger()`. Import `deliver` from workstation-setup.ts; repo-sync.ts does not import from there yet, and workstation-setup.ts does not import repo-sync.ts, so there is no import cycle.
6. `requestReleaseFacts` as today.

The callers in `runner-gateway/handlers.ts` (356 `repo.sync_status`, 962 `repo.sync` result) stay as they are.

### 3. What happens next (no change needed)

- The runner answers `env.ensure`, and `applyEnvEnsureResult` records `EnvironmentPrepared`.
- If the check is ready, the cards are dispatched by `dispatcher.trigger()`.
- If it fails for another reason, `syncEnvironmentNotice` raises its notice with the new reason.
- If the repository were still reported empty, `syncEmptyRepoNotices` opens one new item, because the previous one is resolved. There is never more than one open item. A loop is not realistic: `env.ensure` reports "empty" only when origin has no commit, which contradicts the sync report.

### Files to change

- `apps/server/src/commands/workstation-setup.ts`: `recheckEnvironmentEvents` (split out of `recheckProjectEnvironment`) and `firstBranchEvents` (new, exported).
- `apps/server/src/commands/repo-sync.ts`: the `writeSyncStatus` helper, the pre-check, the transactional path and the delivery after commit.
- `apps/server/test/empty-repo.test.ts` (extend it) or a new `apps/server/test/empty-repo-first-branch.test.ts`, with the same `createWorld`/`FakeRunner` harness.
- No change to `shifts.ts`, `projects.ts`, `handlers.ts`, the runner, the web app, the shared protocol or migrations.

### Risks

- **Heartbeat cost.** Without the pre-check, every periodic sync would take the global append lock. Keep the pre-check outside the tx, and repeat the authoritative read inside it.
- **A shared remote across projects.** The match is on `remote_url_normalized`, so one report resolves the items of every project. The sibling rows' later reports then find nothing and do nothing. Each project is re-checked exactly once.
- **A wrong-branch-name repository.** Its sync reports `error`/`origin-missing-branch`, and `BRANCH_ON_ORIGIN` filters that out. No re-check happens.
- **Re-check scope.** "Check again" re-checks every workstation of the project, so this path does the same. Requirement 1 asks for exactly that behaviour. The item is one per project and repository, not per workstation, so re-checking only the reporting workstation could leave a second workstation's environment failed.
- **Back-off pauses.** A card that was held back by the rejection pause from `branchProblemEvents` (`rejectionBackoffEvents`) still sits out its pause. "Check again" has the same behaviour today, so it is out of scope here.

## Acceptance criteria → design

| Criterion | Covered by |
|---|---|
| A sync with `updated` after an outside first commit re-runs the check with no click | Pre-check plus `firstBranchEvents` → `recheckEnvironmentEvents` (`manual`) → `deliver` |
| A passing re-check lets cards start | The normal `applyEnvEnsureResult` → `dispatcher.trigger()`, plus a trigger after the commit |
| The empty-repository item is resolved | `resolveDeskItem` in the same tx |
| Several projects: each re-checked once | Match by `remote_url_normalized`; a `Map` per project; resolved items make the sibling reports no-ops |
| An `updated` sync on a non-empty repository: no re-check | No open item → the pre-check returns nothing → plain upsert |
| Repeated first-branch reports: at most one re-check | The item is resolved in the same tx under the global append lock; the second report finds none |
| A bootstrap-held project is not re-checked | Explicit `bootstrapHoldsEnvironment` skip in `firstBranchEvents` |
| The initial-commit path and "Check again" are unchanged | `applyInitialCommitResult` is untouched; `recheckProjectEnvironment` keeps its signature and behaviour |
| Server tests | See the test plan below |

## Test plan for the builder (server, `createWorld` harness as in empty-repo.test.ts)

Setup for each test: `reset()`, then let an `env.ensure` answer with `emptyReport()`, so one open `repoEmpty` item exists.

1. **First branch through `repo.sync_status`.** Send `{repoId: w.repoId, workingBranch: 'main', state: 'updated', ahead: 0, behind: 0, dirty: false, onBranch: true, checkedOutBranch: 'main', checkedAt}`. Expect:
   - exactly one new `env.ensure` command for the project;
   - one `EnvironmentPrepareRequested` event with reason `manual`;
   - the item `resolved`.
   Then answer `env.ensure` as ready, and check that the environment is `ready`.
2. **The same through the `repo.sync` command result path.** This is optional, because the same function handles it.
3. **The report sent twice.** Exactly one `env.ensure` command and one `EnvironmentPrepareRequested`.
4. **A non-empty repository.** With no item open, an `updated` report gives no `env.ensure` and no event.
5. **An `error`/`origin-missing-branch` report while the item is open.** No re-check, and the item stays open.
6. **Two projects with the same remote.** Each has its own item. One report resolves both items and gives one request per project. A later report for the second project's `repoId` adds nothing.
7. **A bootstrap-held project.** Insert a `bootstrap_jobs` row with a `commit` step that is not done, and insert the item directly, because `emptyRepoNoticeEvents` never creates one for a bootstrap project. Expect: the item resolved, and no `env.ensure`.
8. **Regression.** The existing empty-repo.test.ts cases ("one click", "a shift turned away") and the "Check again" tests still pass.

Manual or E2E check, left to the tester and owner:

1. Create an empty repository in a test project and let its check fail.
2. Push a first commit from outside the platform.
3. Wait for the runner's sync.
4. On the Environments page, check that the check re-ran without a click and that a waiting card starts.
