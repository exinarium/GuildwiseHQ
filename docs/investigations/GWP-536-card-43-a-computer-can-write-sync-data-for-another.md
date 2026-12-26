# GWP-536: sync status from a workstation that does not hold the repository

Target branch: `development`, `apps/server` only. No protocol change (`packages/shared` stays as it is).

## 1. Question

`applyRepoSyncStatus` (`apps/server/src/commands/repo-sync.ts`) accepts any `repoId` that exists in `project_repos`.
A connected runner can name another organization's repository and the server then:

- upserts `repo_sync_status (workstation_id, project_repo_id)` for that repository (shown on the other project's page);
- for an open "no commits yet" item, runs the first-branch path (GWP-476 already limits *which* projects that touches,
  but the gate in front of it is still only "the repo id exists");
- calls `requestReleaseFacts(ctx, repoId, 'sync', { workstationId })`. For the `sync` trigger the command goes to the
  **reporting** workstation when it has the release-facts capability, so `repo.release_facts` carries the other
  project's settings (component rules, `projectRepos` list, post-as field, branches) to the attacker's runner.

Where is the gap, what is the one guard, and which other runner messages need it?

## 2. Findings

### 2.1 The two entry points

| Entry | Code | Where the repo id comes from |
|---|---|---|
| `repo.sync_status` (periodic) | `handlers.ts` `handle`, `case 'repo.sync_status'` (≈ line 360) | `msg.status.repoId`, runner-chosen |
| `command.result` of `repo.sync` | `handlers.ts` `applyCommandResult`, `cmd?.type === 'repo.sync'` (≈ line 980) | `msg.result.repoId`, runner-chosen. The command itself is checked to belong to the workstation (`cmd.workstation_id !== conn.workstationId` → dropped), but the *result's* repoId is never compared with `cmd.payload.repoId`. |

Both call `applyRepoSyncStatus(ctx, workstationId, raw)`. That function is the only writer of `repo_sync_status`
(the other mentions are `queries/misc.ts` reads and the rebuild table list), so a guard inside it covers every caller.

### 2.2 What "holds" means today

- `workstation_repos (workstation_id, project_repo_id)` is the server's record of the clones a workstation holds. It
  is written only by `RunnerHandlers.matchRepos`, which matches the reported remotes against project repositories
  **joined with `activeMemberJoin('pr.project_id', userId)`**. So a row can only be created for a project where the
  workstation's user is an active member.
- Rows are **not** removed when a member is removed or downgraded (no projection deletes `workstation_repos` on
  `ProjectMemberRemoved` / `OrgMemberRemoved`; only project removal does, `projections/projects.ts:205`). They only
  disappear at the next `repos.report`/hello. Therefore "held" alone is not enough: a removed member's workstation
  still "holds" the repository until it reconnects. That is why the card wants both checks.
- The same file already uses exactly this notion for the user-facing "Sync now" (`requestRepoSync`:
  `workstations w JOIN workstation_repos wr ON wr.workstation_id = w.id AND wr.project_repo_id = $3`), and the release
  paths (`release/facts.ts`, `release/publish.ts`, `release/ship.ts`, `pr-only.ts`, …) all pick holders the same way.

### 2.3 What "active member" means today

`activeMemberJoin(projectCol, userCol)` in `commands/workstation-setup.ts:50` is documented as *"The one rule linking
a workstation to a project"*. GWP-476 reused it in `OPEN_EMPTY_ITEMS_SQL` / `hasOpenEmptyRepoItem`
(`workstation-setup.ts` ≈ 752-790). It is the helper to reuse; no new membership rule.

### 2.4 Why not `wsServesOrgSql`

The card mentions `wsServesOrgSql` (`simulation/fit.ts`, used by `workstation-repos.ts` for *reference* repositories)
as an example. It is the wrong rule here:

- It decides whether a workstation *does agent work* for an organization ("Works for"). A project member who has not
  ticked "Works for" still holds a clone and `seedRepoSync` still asks that clone for its status; refusing the answer
  would hide the clone's state and break the normal case.
- `addMember` + `pairWorkstation` in the test helpers creates no serving row, and the existing GWP-476 test
  "a member removed or only invited no longer resolves… an active member's sync does resolve it"
  (`test/empty-repo.test.ts`) relies on an active member's sync being accepted. A serving check would turn that red.
- Cross-organization isolation is already given by `workstation_repos` + active project membership: a workstation can
  only hold a repository of a project its user is an active member of.

So: **held = `workstation_repos` row for (this workstation, this repository); member = the workstation's user is an
active member of the repository's project (`activeMemberJoin`).**

### 2.5 Audit of the other runner-to-server messages

Every member of `RunnerToServerSchema` (`packages/shared/src/protocol/runner.ts:3355`) was checked for a repository
id (or a project id that resolves to a repository):

| Message | Id it carries | Status |
|---|---|---|
| `repo.sync_status` | `status.repoId` | **Gap. Guarded by this card.** |
| `command.result` (`repo.sync`) | `result.repoId` | **Gap. Guarded by this card**, plus result repoId must equal `cmd.payload.repoId`. |
| `command.result` (every other type) | none from the runner: all `apply*Result` handlers take the repo/project from `cmd.payload` (server-written), and the command is already bound to the workstation in `handle` | Already guarded (command ownership check). No change. |
| `hello` / `repos.report` (repos, brokenRepos) | remote URLs | Already guarded: `matchRepos` matches only under `activeMemberJoin`. This is the source of "held". No change. |
| first-branch path inside sync | `repoId` → other repos on the same remote | GWP-476 (`hasOpenEmptyRepoItem`, `firstBranchEvents`, `OPEN_EMPTY_ITEMS_SQL`). Kept; the new guard runs before it. |
| `release.artefact.prepared` | releaseId, targetId | Already guarded: needs a `release.prepare` command sent to this workstation (R30). No change. |
| `run.status`, `run.plan.saved`, `run.replay.failed` | envId | Already guarded: `run_environments.workstation_id = $ws`. No change. |
| `deploy.progress`, `ci.progress`, `postmerge.progress`, `suite.progress` | runId / jobId | Already guarded: `… AND workstation_id=$2`. No change. |
| `worktrees.query` | local paths | Reads only this workstation's worktrees. No change. |
| `tool.request` | projectId, orgId | Not a repository id. Already checks project.org_id = orgId and that the workstation serves the org / its user is an org member. No change. |
| `tools.report` | projectIds[] | Not a repository id; stored on the workstation's own rows only. No change. |
| `capabilities.project.report` | projectId | Not a repository id. Checks org membership only (not project membership). **Out of scope; follow-up suggested** (see 6). |
| `vault.status` | vaultId | Not a repository id. Writes a `workstation_vaults` row for any vault and may queue recipe/CI inspection of that vault's project. **Out of scope; follow-up suggested** (see 6). |
| `git.report`, `integrations.*`, `jira.report`, `storage.*`, `relay.*`, `shift.*`, `chat.*`, the rest | no repository id | Not affected. |

Result: only the two sync entry points take a runner-chosen repository id and act on it. Both are fixed by one guard.

## 3. Options

| | Option | For | Against |
|---|---|---|---|
| A | Guard in each caller in `handlers.ts` | Explicit at the boundary | Two copies; a future caller can skip it (card asks for no bypass) |
| **B** | **One helper in `workstation-setup.ts` next to `activeMemberJoin`, called first thing in `applyRepoSyncStatus`** | One guard, no bypass, sits beside GWP-476's helpers, reuses `activeMemberJoin` | none |
| C | Fold the check into `writeSyncStatus` SQL (`INSERT … SELECT … WHERE EXISTS`) | Atomic | Does not stop `requestReleaseFacts` / first-branch; cannot say which check failed |

**Recommendation: B**, plus the result-vs-command repoId check in `applyCommandResult` (defence in depth; it is a
property of the command, so it belongs there).

## 4. Design

### 4.1 New helper (`apps/server/src/commands/workstation-setup.ts`, beside `hasOpenEmptyRepoItem`)

```ts
/** Why a workstation's report about a repository is refused (null: it may report). */
export type RepoReportRefusal = 'unknown_repo' | 'not_held' | 'not_active_member';

/**
 * May this workstation report on this project repository? It must hold the clone (a `workstation_repos` row, which
 * `matchRepos` only writes for projects of its user) AND its user must still be an active member of the repository's
 * project (rows outlive a removal until the next repos report). One rule for every runner report naming a repository.
 */
export async function repoReportRefusal(
  db: Queryable,
  workstationId: string,
  repoId: string,
): Promise<RepoReportRefusal | null> {
  const r = await one<{ held: boolean; member: boolean }>(
    db,
    `SELECT EXISTS (SELECT 1 FROM workstation_repos wr
                     WHERE wr.workstation_id = $2 AND wr.project_repo_id = pr.id) AS held,
            EXISTS (SELECT 1 FROM workstations w ${activeMemberJoin('pr.project_id', 'w.user_id')}
                     WHERE w.id = $2) AS member
       FROM project_repos pr WHERE pr.id = $1`,
    [repoId, workstationId],
  );
  if (!r) return 'unknown_repo';
  if (!r.held) return 'not_held';
  if (!r.member) return 'not_active_member';
  return null;
}
```

Notes for the builder:
- `$1` is `uuid`; `RepoSyncStatusSchema` already enforces `z.uuid()`, so no cast error is possible. Keep the order
  `unknown_repo` → `not_held` → `not_active_member` (the log names the first failed check).
- Do not filter on `pr.removed_at` or `w.status`: today's behaviour for a removed repository is unchanged (the existing
  `SELECT 1 FROM project_repos WHERE id=$1` did not filter either), and a connected workstation is authenticated.
- `activeMemberJoin` is only ever called with literal column refs (its doc says so): keep it that way.

### 4.2 `applyRepoSyncStatus` (`apps/server/src/commands/repo-sync.ts`)

Replace the existence check (current lines 28-29) with the guard; nothing else moves:

```ts
export async function applyRepoSyncStatus(
  ctx: Ctx,
  workstationId: string,
  raw: unknown,
  opts: { expectedRepoId?: string } = {},
): Promise<void> {
  const p = RepoSyncStatusSchema.safeParse(raw);
  if (!p.success) return;
  const s: RepoSyncStatus = p.data;
  // GWP-536: a runner reports only on a clone it holds, for a project its user is an active member of; anything else
  // writes nothing, asks nothing and sends nothing back (the release facts would carry the project's settings).
  const refused =
    opts.expectedRepoId !== undefined && opts.expectedRepoId !== s.repoId
      ? 'not_the_command_repo'
      : await repoReportRefusal(ctx.pool, workstationId, s.repoId);
  if (refused) {
    ctx.log.warn({ workstationId, repoId: s.repoId, check: refused }, `repo sync status refused: ${refused}`);
    return;
  }
  // … unchanged from here: hasOpenEmptyRepoItem / withAppendTx / writeSyncStatus / firstBranchEvents / deliver /
  //   dispatcher.trigger / requestReleaseFacts
}
```

- The guard runs before every write and every request: `writeSyncStatus`, `firstBranchEvents` + `ctx.store.append`,
  `deliver`, `dispatcher.trigger`, `requestReleaseFacts` (which is the only `enqueueRunnerCommand` reachable here).
- Log line: workstation id, repository id, failed check. No project name, no settings, no status detail
  (constraint: no other organization's data in the log). Use `ctx.log.warn` like the neighbouring
  `command.result for a command this workstation does not own` warning.
- Returns normally: the `handle` switch returns, the connection stays up, no ack is involved (sync status is not an
  acked type; `command.result` is acked by `handle` after `applyCommandResult` as today).
- `RepoReportRefusal` gets the extra literal `'not_the_command_repo'` either in the type (preferred: widen the local
  `refused` variable type to `RepoReportRefusal | 'not_the_command_repo'`) — keep the helper's own return type narrow.

### 4.3 `applyCommandResult` (`apps/server/src/runner-gateway/handlers.ts`, `repo.sync` branch)

```ts
} else if (cmd?.type === 'repo.sync') {
  await completeCommand(this.ctx.pool, msg.commandId, true, undefined, this.ctx.clock.now());
  if (msg.ok)
    await applyRepoSyncStatus(this.ctx, conn.workstationId, msg.result, {
      expectedRepoId: typeof cmd.payload?.repoId === 'string' ? cmd.payload.repoId : undefined,
    });
}
```

The command is still completed (it was answered; leaving it pending would make `queueSync` think one is in flight
forever). `handle`'s `case 'repo.sync_status'` needs no change: the guard is inside the function.

### 4.4 Data model / API / protocol

No migration, no route, no shared schema change, no web change.

## 5. Tests (`apps/server/test/repo-sync-isolation.test.ts`, new file)

Model it on the GWP-476 block in `test/empty-repo.test.ts` (two organizations on one world): `createWorld`, a second
user via `w.t.userSession(uniqueEmail(...))` who creates project B and repository B, `pairWorkstation` +
`FakeRunner.connect` + `hello({ repos: [...], capabilities: [RELEASE_FACTS_CAPABILITY] })` for B. Give A's runner the
same capability (`w.connectRunner({ hello: false })` then `r.hello({... capabilities: [RELEASE_FACTS_CAPABILITY] })`)
so a release-facts request *could* be sent to it (otherwise "none sent" proves nothing). Set
`project_repos.working_branch='dev'` and `main_branch='main'` on both repositories so `requestReleaseFacts` would
queue, and `DELETE FROM repo_release_facts` before each case (the `sync` trigger is throttled for 30 minutes after a
row's `updated_at`, which would make "no request" vacuous). Spy on the logger with `vi.spyOn(w.t.app.ctx.log, 'warn')` (pattern: `public-forms-complete-race.test.ts`).
Do **not** touch `test/helpers/db.ts` (GWP-504 owns it).

Use a different remote for B (e.g. a second fake URL) in the cross-org cases so "not held" is the reason, and keep one
case on the same remote to show that same-remote in another org is still refused.

Assertions per refused case ("nothing happened"):
- no `repo_sync_status` row for (A's workstation, repo B), and B's own row (written first by B's runner) unchanged;
- no new `events` for project B (`max(seq)`), no desk item change;
- no `repo_release_facts` row change for repo B, no `runner_commands` row added for A's workstation, no
  `repo.release_facts` / `env.ensure` frame on A's or B's runner;
- the warn spy was called with `{ workstationId, repoId, check }` and the expected `check`;
- A's runner is still connected (a following normal report from it is stored).

| # | Case | Entry point | Expected `check` |
|---|---|---|---|
| 1 | A's workstation reports repo B | `repo.sync_status` | `not_held` |
| 2 | A's workstation answers its own `repo.sync` command with `result.repoId = repoB` (enqueue the command for A with `enqueueRunnerCommand(w.t.app.ctx.pool, wsA, 'repo.sync', { repoId: w.repoId, ... })`, read the frame, answer) | `command.result` | `not_the_command_repo` |
| 3 | A queues a `repo.sync` *for repo B* on A's workstation directly in the DB (simulates a stale/forged command) and answers it with repo B | `command.result` | `not_held` (proves the guard also holds on the command path when the repo ids match) |
| 4 | Member M of project A (`addMember` + `connectMemberRunner`, holds the repo), then `project_members.status` set to `removed` (and `invited`) | `repo.sync_status` | `not_active_member` |
| 5 | Second workstation of A's owner (`pairWorkstation`, hello with **no** repos) reports A's repo | `repo.sync_status` | `not_held` |
| 6 | Happy path: A reports its own repo | both entry points | row written, `repo_release_facts` pending with `workstation_id = A`, `repo.release_facts` frame on A, no warn with `check` |
| 7 | Positive control: B reports repo B | `repo.sync_status` | B's row written (shows case 1 is not vacuous) |

Regression: `test/empty-repo.test.ts` (GWP-458, GWP-476 blocks) and `test/shift-stop-sync.test.ts` must stay green
unchanged. I checked them against the guard: every report they expect to be applied comes from a runner whose hello
holds the repository and whose user is an active member; the ones sent for a repository the runner does not hold
(`sendSync(repo2)` in "two projects on the same remote", the removed/invited member) already expect no effect.

Run: `pnpm --filter ./apps/server exec vitest run test/repo-sync-isolation.test.ts test/empty-repo.test.ts
test/shift-stop-sync.test.ts`, then the server typecheck. These tests need the test Postgres the server suite uses
(as the existing files do); they are server unit/integration files of the normal `apps/server` suite, no E2E.

## 6. Risks and follow-ups

- **Legitimate report refused after a membership change**: wanted (AC2). The runner keeps reporting; it is refused
  until the user is active again. Only a warn per report: the periodic report is every few minutes per clone, so the
  log volume is small. If that is too chatty later, downgrade to `debug` for `not_held` only; not now (AC asks for a
  logged warning).
- **Repository added after the hello** (the runner has the clone but `matchRepos` has not run since): its sync is
  refused until the next `repos.report`. `seedRepoSync` only asks for held clones, so the runner does not report it
  anyway in practice. Accepted.
- **Performance**: one indexed lookup per report (PK on `project_repos`, PK on `workstation_repos`
  (workstation_id, project_repo_id), `project_members` by (project_id, user_id)). Replaces the existing existence
  query, so roughly the same cost.
- Follow-ups outside this card (filed as backlog suggestions, not built here):
  1. `capabilities.project.report` checks org membership, not project membership, before appending to the project's
     stream and refreshing its desk notice.
  2. `vault.status` accepts any vault id (writes `workstation_vaults`, may queue recipe/CI inspection for that vault's
     project) without checking that the workstation holds the vault.

## 7. Acceptance criteria → design

| AC | Covered by |
|---|---|
| Cross-org report writes nothing, requests nothing, logs | Guard first in `applyRepoSyncStatus` (4.2); tests 1, 2, 3 |
| Not / no longer active member refused, same org | `not_active_member` via `activeMemberJoin` (4.1); test 4 |
| Same org, other workstation's repository refused | `not_held` via `workstation_repos` (4.1); test 5 |
| Both entry points | Guard inside the shared function + `expectedRepoId` on the command path (4.2, 4.3); tests 1 and 2/3 |
| Normal report unchanged | Code after the guard untouched; test 6 + existing `empty-repo` / `shift-stop-sync` files |
| Other runner messages audited, list on the card | Section 2.5; the builder posts that table on the card thread |
| No dropped connection / unhandled error | Guard returns, never throws; test asserts a later normal report from the same runner is applied |
| Two-org automated tests pass, suite passes | Section 5 |
