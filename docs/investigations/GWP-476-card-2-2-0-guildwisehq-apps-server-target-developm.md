# GWP-476: scope the first-branch "no commits yet" check to the reporting workstation's projects

Base: `development` at `fbadafd62`. Area: `apps/server` only.

## 1. Question

When a workstation reports a repository sync status, `applyRepoSyncStatus` (`apps/server/src/commands/repo-sync.ts:24`)
checks for open `repo_empty` Desk items (`hasOpenEmptyRepoItem`). If it finds one, it resolves them and re-runs the
environment check (`firstBranchEvents`). Both use `OPEN_EMPTY_ITEMS_SQL`
(`apps/server/src/commands/workstation-setup.ts:743`), which matches items **only by remote address**:

```sql
SELECT d.id, d.project_id FROM desk_items d
  JOIN project_repos pr ON pr.id::text = d.data->>'repoId' AND pr.removed_at IS NULL
  JOIN project_repos me ON me.id = $2 AND me.remote_url_normalized = pr.remote_url_normalized
 WHERE d.subkind = $1 AND d.status = 'open'
```

So two organizations that use the same remote share each other's items. A sync from organization A's workstation:

- resolves B's Desk item (a `DeskItemResolved` event in B's scope);
- calls `recheckEnvironmentEvents` for B's project, which runs `projectWorkstations(B)` and queues `env.ensure` on
  **B's workstations** (plus `EnvironmentPreparing`-style events in B's project stream).

How do we limit this to the projects where the reporting workstation's user is an active member, using the rule that
`handlers.ts` already uses, in one SQL query?

## 2. Findings

1. **One caller.** `applyRepoSyncStatus(ctx, workstationId, raw)` is the only caller of both functions (lines 32 and 35).
   It already has `workstationId`. Its callers (`handlers.ts:360` `repo.sync_status`, `handlers.ts:981` the result of
   `repo.sync`) pass `conn.workstationId`, the authenticated connection's workstation. No protocol or payload change is
   needed.
2. **The membership rule.** `RunnerHandlers.matchRepos` (`handlers.ts:1806` and `:1837`) links a reported clone to a
   project repository only through:
   ```sql
   JOIN project_members pm ON pm.project_id = pr.project_id AND pm.user_id = $2 AND pm.status = 'active'
   ```
   with `$2 = conn.userId` (the workstation's user). `projectWorkstations` (`workstation-setup.ts:50`) uses the same
   join with `pm.user_id = w.user_id`. There is no shared helper today. The rule appears inline about 64 times across
   `apps/server/src`. `authz/scope.ts` `VISIBLE_PROJECTS_SQL` is a **different**, stricter rule (it also hides projects
   of suspended organizations from non-owners), so it is not the one to reuse here.
3. **Membership implies the organization.** `project_members` is keyed `(project_id, user_id)` and a project belongs to
   exactly one organization. An active row in B's project means the user really is a member there, so no separate
   organization check is needed. A user who is a member of projects in both A and B gets both resolved. That is right:
   the card asks for "each of that user's projects that use the repository".
4. **Status values.** `project_members.status IN ('invited','active','removed')` (migration 0004). `'active'` only is
   the rule. Invited and removed rows do not count.
5. **Item project = repository project.** Every `repo_empty` item is created by `emptyRepoNoticeEvents` with
   `projectId: project.id` and `data.repoId` of a repository of that same project (`workstation-setup.ts:464-506`), so
   `d.project_id = pr.project_id` by construction. The scope must be on **`d.project_id`**, because that is the project
   whose item is resolved and whose workstations are re-checked (`firstBranchEvents` loads the project from
   `it.project_id`).
6. **Indexes.** The new joins are a primary-key lookup on `workstations(id)` and on `project_members(project_id,
   user_id)` (PK). `project_members_user` (partial on `user_id WHERE status='active'`) also exists. **No migration
   is needed.**
7. **Row multiplicity.** The PK of `project_members` gives at most one `pm` row per item, and `w` is a single row,
   so the query returns the same rows as today, only filtered. `ORDER BY d.created_at` and `LIMIT 1` keep working.
8. **Adjacent issue, out of scope (filed as a backlog suggestion).** `applyRepoSyncStatus` accepts any `repoId` in
   the payload. The workstation does not have to hold a clone of it (`workstation_repos`) or belong to its project. So
   a workstation can write a `repo_sync_status` row for another organization's repository. With `trigger='sync'`,
   `requestReleaseFacts` then queues `repo.release_facts` for that repository on the reporting workstation, which
   updates the other project's `repo_release_facts` row and sends its remote and component rules to the reporting
   runner. This card's fix holds regardless of which `repoId` is reported, because the filter is on the workstation's
   user, not on the reported repository. Gating the whole handler is a separate change (the card forbids touching the
   sync handling beyond the membership scope).

## 3. Options

| | Option | Verdict |
|---|---|---|
| A | Add `JOIN workstations w ON w.id = $3` plus the membership join on `d.project_id` to `OPEN_EMPTY_ITEMS_SQL`, with the join text coming from one shared helper that `handlers.ts` `matchRepos` and `projectWorkstations` also use | **Recommended** |
| B | Same SQL, but the membership join written inline again | Rejected: the card says to reuse the rule and not write a second definition |
| C | Load the items by address, then filter in TypeScript against the workstation's project list | Rejected: requirement 3 (the filter must be in SQL) and the "one query" constraint |
| D | Use `VISIBLE_PROJECTS_SQL` from `authz/scope.ts` | Rejected: a different rule (organization status), not the `handlers.ts` one. It would change single-org behaviour for a suspended organization |
| E | Also require the workstation to "work for" the organization (R9 `workstation_orgs`) or `w.status='active'` | Rejected: not part of the `handlers.ts` rule. The connection is already authenticated. Clones are linked by membership alone, so adding this would make the two rules differ |

## 4. Design

### 4.1 Shared membership fragment (`apps/server/src/commands/workstation-setup.ts`)

Put it in `workstation-setup.ts`, next to `projectWorkstations` (which already applies the rule).
`handlers.ts` already imports from this module (line 174), so no new import edge is needed and there is no cycle.

```ts
/**
 * The one rule linking a workstation to a project: its user is an active member of the project (invited and removed
 * rows do not count). Used wherever a workstation's report may touch a project (repository matching, the
 * workstations of a project, the first-branch check). Only ever called with literal column references or placeholders.
 */
export const activeMemberJoin = (projectCol: string, userCol: string): string =>
  `JOIN project_members pm ON pm.project_id = ${projectCol} AND pm.user_id = ${userCol} AND pm.status = 'active'`;
```

Use it in four places. The SQL it produces is byte-for-byte the SQL there today, apart from the new query:

- `projectWorkstations`: `activeMemberJoin('$1', 'w.user_id')`. Note the existing order is
  `pm.user_id = w.user_id AND pm.project_id = $1`; the operands only swap places, so the meaning is the same.
- `handlers.ts:1806` and `handlers.ts:1837` (`matchRepos`): `activeMemberJoin('pr.project_id', '$2')`.
- The new `OPEN_EMPTY_ITEMS_SQL` (below).

Do not touch the other ~60 inline copies in other modules: they belong to other features. One shared definition for
the workstation-to-project link is what the card asks for. A wider sweep can be its own card if the owner wants one.

### 4.2 The scoped query

```ts
/**
 * Open "no commits yet" items of every project repository with the same remote as `repoId`, in the projects where the
 * reporting workstation's user is an active member (another organization's project on the same remote is never
 * touched: GWP-476).
 */
const OPEN_EMPTY_ITEMS_SQL = `SELECT d.id, d.project_id FROM desk_items d
   JOIN project_repos pr ON pr.id::text = d.data->>'repoId' AND pr.removed_at IS NULL
   JOIN project_repos me ON me.id = $2 AND me.remote_url_normalized = pr.remote_url_normalized
   JOIN workstations w ON w.id = $3
   ${activeMemberJoin('d.project_id', 'w.user_id')}
  WHERE d.subkind = $1 AND d.status = 'open'`;
```

- Keep `pr.removed_at IS NULL` and the `remote_url_normalized` comparison exactly as they are. Addresses are not
  stored or compared differently.
- Scope on `d.project_id` (finding 5).
- Because `OPEN_EMPTY_ITEMS_SQL` now interpolates a function call, declare it **after** `activeMemberJoin` in the file
  (module-level `const` order matters).

### 4.3 Signatures

```ts
export async function hasOpenEmptyRepoItem(db: Queryable, repoId: string, workstationId: string): Promise<boolean> {
  return !!(await one(db, `${OPEN_EMPTY_ITEMS_SQL} LIMIT 1`, [DESK_SUBKIND.repoEmpty, repoId, workstationId]));
}

export async function firstBranchEvents(
  ctx: Ctx, tx: Tx, repoId: string, workstationId: string, branch: string,
): Promise<{ events: AppendInput[]; workstationIds: string[] }> {
  const items = await rows(tx, `${OPEN_EMPTY_ITEMS_SQL} ORDER BY d.created_at`, [
    DESK_SUBKIND.repoEmpty, repoId, workstationId,
  ]);
  // ...the rest unchanged
}
```

Update the doc comment of `firstBranchEvents`: "...of a repository with the same remote **in a project where the
reporting workstation's user is an active member**...".

The rest of `firstBranchEvents` stays as it is: an item in a non-active project is still resolved. The re-check runs
only for active projects and skips projects the bootstrap job holds. It covers all workstations of a matched project
(`recheckEnvironmentEvents` with no `workstationId`), including other members' workstations, as today. Those are
workstations of the matched project only, so nothing leaves the project.

`repo-sync.ts`:

```ts
if (branchOnOrigin(s) && (await hasOpenEmptyRepoItem(ctx.pool, s.repoId, workstationId))) {
  ...
  const { events, workstationIds } = await firstBranchEvents(ctx, tx, s.repoId, workstationId, s.workingBranch);
```

Put `workstationId` before `branch` (or use an options object). Then a call that is not updated fails the type check,
instead of a branch name ending up in the `$3` uuid slot.

### 4.4 Not changed

Runner protocol, `RepoSyncStatusSchema`, `writeSyncStatus`, `requestReleaseFacts`, `emptyRepoNoticeEvents`,
`syncEmptyRepoNotices`, `applyInitialCommitResult`, `apps/runner`, `apps/web`, migrations.

## 5. Tests (`apps/server/test/empty-repo.test.ts`, inside the GWP-458 `describe`, or a new file next to it)

Setup for the second organization (B). A new user owns a personal organization, so a project they create is in B:

```ts
const otherOwner = await w.t.userSession(uniqueEmail('other-org'));
const projB = await ok<any>(w.t.req('POST', '/api/projects', { cookie: otherOwner.cookie, body: { key: 'OTB', name: 'Other' } }), 201);
const repoB = (await ok<any>(w.t.req('POST', `/api/projects/${projB.project.id}/repos`,
  { cookie: otherOwner.cookie, body: { name: 'toy', remoteUrl: REPO_URL } }), 201)).repos[0].id;
const wsB = await pairWorkstation(w.t, otherOwner, 'other-box');
const rB = await FakeRunner.connect(w.baseUrl, wsB.runnerToken);
rB.hello({ repos: [{ remoteUrl: REPO_SSH, localPath: '/tmp/toy-other', headBranch: 'main' }],
           runtimes: MOCK_RUNTIME, sudoKey: { keyId: 'beefbeefbeefbeef', publicKey: 'BBBB' } });
await rB.waitFor('welcome');
```

Traps:
- **B's runner must announce a key (`sudoKey`).** `environmentRequestEvents` queues nothing on a workstation without
  `workstation_keys` (line 348). Without the key, "nothing queued on B" passes even with the bug in place. Prove the
  setup first: B's own `emptyCheck` must produce `env.ensure` on `rB`.
- `emptyCheck` in the file is bound to `owner` and `r`. Add a variant that takes the session and runner
  (`emptyCheckOn(session, runner, projectId, repoId)`).
- Assert that `projects.org_id` differs for A and B, so the test really covers two organizations.
- Close `rB` in `finally` or `afterAll`. `reset()` only clears Desk items, so a project B created once can be reused
  across tests.

Cases:
1. **Cross-org (AC 1, 2).** Open items in A (`w.projectId`/`w.repoId` via `r`) and in B (via `rB`). Snapshot B:
   the Desk item row, `SELECT max(seq) FROM events WHERE project_id=$B`, `SELECT count(*) FROM runner_commands WHERE
   workstation_id=$wsB`, `rB.of('command')` length. `sendSync(w.repoId)` from `r`. Expect A's item `answered` and
   one more `env.ensure` on `r`. B's item still `open` and its row unchanged, B's event seq, command count and
   received frames unchanged. **Before the fix this test fails** (B's item gets resolved and `env.ensure` goes to `rB`).
   Positive control at the end: a sync from `rB` resolves B's item.
2. **`hasOpenEmptyRepoItem` (AC 3).** Only B holds an open item. Call `hasOpenEmptyRepoItem(w.t.app.ctx.pool, w.repoId,
   w.workstationId)` directly and expect `false`; with `wsB.workstationId`, expect `true`. Optional: also
   `sendSync(repoB)` from `r` (A's runner naming B's repository id). B's Desk item, events and `rB` commands stay
   unchanged. Do **not** assert on `repo_sync_status` or `repo_release_facts` there: those writes are the
   out-of-scope issue in finding 8.
3. **Removed or inactive membership (AC 4).** `addMember(w, 'gone')` plus `connectMemberRunner`. Open A's item, then
   `UPDATE project_members SET status='removed' WHERE project_id=$A AND user_id=$member` (or the remove-member API
   if there is one). A sync from the member's runner leaves A's item open and queues no `env.ensure`. Repeat with
   `status='invited'` if cheap. Also check `hasOpenEmptyRepoItem(pool, w.repoId, member.workstationId)` is `false`.
4. **Same-org regression (AC 5).** The existing tests, including "two projects on the same remote are each checked
   once", pass unchanged (the world owner is an owner/active member of both projects).
5. **Shared rule (AC 6).** Covered by code (all users call `activeMemberJoin`). The existing workstation-repos and
   `matchRepos` tests (for example the ones on hello and rescan) must stay green.

Run `pnpm --filter @aom/server typecheck` and `pnpm --filter @aom/server exec vitest run <files>` for `empty-repo.test.ts` and the files that use
`matchRepos` / `projectWorkstations` (workstation repos, repo clone, environment). Note in the handoff any failures
that are already present on the base commit (GWP-474 tracks 4 red server tests on `development`).

## 6. Acceptance mapping

| Acceptance criterion | Where it is met |
|---|---|
| A's sync resolves only A's item; B's stays open | §4.2 join on `d.project_id` + `w.user_id`; test 1 |
| Nothing queued on B's workstations, nothing written to B | `firstBranchEvents` only sees A's items, so `projects` and `recheckEnvironmentEvents` only touch A; test 1 |
| `hasOpenEmptyRepoItem` false for a non-member even when B has an item | §4.3 signature + same query; test 2 |
| Removed/inactive membership triggers nothing | `pm.status = 'active'` in the shared rule; test 3 |
| Single-org unchanged, existing tests pass | Same rows for members; rest of `firstBranchEvents` untouched; test 4 |
| Filter in SQL, rule = `handlers.ts` | `activeMemberJoin` used by `matchRepos` and the new query; §4.1 |

## 7. Risks

- **Wrong placeholder order.** A branch name in the uuid slot is a runtime SQL error on every sync. Mitigation:
  reorder the parameters so the type check catches a call that was not updated (§4.3), plus test 1.
- **Changing `handlers.ts` SQL by mistake.** The fragment must produce the same text. Run the existing repository
  matching tests.
- **Fragment misuse.** Interpolating a non-literal value would be SQL injection. The doc comment says literals only.
  All four call sites pass constants.
- Heartbeat cost: two extra primary-key lookups on a query that already runs on every sync. Negligible.
