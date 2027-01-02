# GWP-619: the last two red tests on core CI

Target branch: development. Repository: GuildwiseHQ (apps/runner, apps/server). Base: 508eebbc5.

## Questions

1. Runner, `apps/runner/test/quiet-approvals.test.ts`, "S2 classification: every field of the real shift start is in the
   key, an IDENTITY id or bookkeeping": how should `devops.platformGuard` (GWP-596) be classified?
2. Server, `apps/server/test/empty-repo.test.ts`, "two projects on the same remote are each checked once" (GWP-458): it
   sometimes sees one item instead of two. Is the test reading too early, or does the server check only one project?

## Part 1: `devops.platformGuard` in the quiet-approval key

### Findings

- The field is `platformGuard: z.boolean().optional()` in `DevopsShiftSchema`
  (`packages/shared/src/devops/index.ts:302`). The server sets it to `true` only for a request on the platform project
  (`apps/server/src/runner-gateway/brief.ts:1503-1509`, `platformGuardOf`, spread at line 1773). Otherwise it is absent.
- Its only effect: `renderDevopsInstructions` adds the platform guard section to the DevOps prompt when it is true
  (`packages/shared/src/prompt/devops.ts:174`). The guard text itself comes from shared code
  (`packages/shared/src/platform/devops-guard.ts`); the message carries only the switch. So the guard can only be "on"
  or "off" (or `false`, which the server never sends but the schema allows).
- The classification is in `apps/runner/src/policy/held.ts`: `IDENTITY` (line 182), `JOB_KEY_FIELDS` (line 204) and
  `BOOKKEEPING` (line 262). `jobProjection` (line 319) copies every `JOB_KEY_FIELDS.devops` field that is not
  `undefined` into the projection, and `r2Key` (line 360) hashes it. The field is in none of the three lists, which is
  why the S2 test (`quiet-approvals.test.ts:967-983`) fails on `devops.platformGuard`.
- Today the field is silently out of the key: a yes given for a request without the guard is matched by `r2Key` for
  the same request with the guard, and the reverse. On a match the APPROVED body runs (`rebind`), so a request that now
  needs the guard would run without it. That is the widening the card forbids.

### Options

| Option | Effect | Verdict |
| --- | --- | --- |
| A. Add `'platformGuard'` to `JOB_KEY_FIELDS.devops` | Guard on vs off (or `false`) gives another key: an approval never moves between them. Bodies without the field keep their key byte for byte (`undefined` is skipped), so every stored approval of a non-platform request still matches. | **Recommended** |
| B. Put it in `BOOKKEEPING.devops` | The approved value would run: a yes given without the guard would run a guarded request without the guard. | Rejected: widens |
| C. Put it in `IDENTITY` | IDENTITY values are taken from the new message and must be uuids (the S2 test checks that the schema rejects non-uuids there). Wrong kind of field. | Rejected |

No reason was found to keep it out of the key. The only cost of A: an approval given for a platform-project request
before this change (key computed without the field) asks once more. That is the safe direction.

`false` and absent give different keys (`jobProjection` keeps `false`, skips `undefined`). The server never sends
`false`; asking again in that case is conservative and needs no special handling.

### Design

`apps/runner/src/policy/held.ts`, `JOB_KEY_FIELDS.devops`, after `'origin'`:

```ts
    // GWP-596: the request is for the platform project and the prompt carries the platform guard (what DevOps may not
    // touch there); a yes given with the guard on never covers the job with it off, or the reverse
    'platformGuard',
```

Nothing else in `held.ts` changes: `jobProjection` and `r2Key` pick it up from the list. `withoutDispatchIdentity`
(S2 version, C2 comparison) already includes the whole `devops` object, so the field is already pinned there.

Tests in `apps/runner/test/quiet-approvals.test.ts`, in the describe "e2e-found-fixes D2: one yes covers the same job as
the real server sends it again", next to the `devops.origin` test (line 904), same shape:

```ts
  it('devops.platformGuard: an approval given with the guard is only reused with the same guard', () => {
    const base = realShaped();
    const guarded = { ...base, devops: { ...base.devops, platformGuard: true } };
    const off = { ...base, devops: { ...base.devops, platformGuard: false } };
    const none = base; // no platformGuard: a request that is not for the platform project
    for (const m of [guarded, off, none]) expect(ShiftStartSchema.safeParse(m).success).toBe(true);
    // the same guard: same key, the approval is reused (also as the server re-sends it)
    expect(r2Key({ ...guarded, devops: { ...guarded.devops } })).toBe(r2Key(guarded));
    const store = recorded(guarded);
    expect(store.match(guarded)?.requestId).toBe(guarded.devops.requestId);
    expect(store.match(serverShapedRedispatch(guarded, 'newRequest'))?.requestId).toBe(guarded.devops.requestId);
    // another guard value or no guard: another key, no reuse, in both directions
    expect(r2Key(off)).not.toBe(r2Key(guarded));
    expect(r2Key(none)).not.toBe(r2Key(guarded));
    expect(store.match(off)).toBeUndefined();
    expect(store.match(none)).toBeUndefined();
    expect(recorded(none).match(guarded)).toBeUndefined();
  });
```

Also add `'devops.platformGuard': d({ platformGuard: true })` to the `changed` table of "each field family that decides
what the job may do changes the key" (line 922). Check that `serverShapedRedispatch` keeps `devops.platformGuard`
(it re-sends the devops object with new ids; if it rebuilds the object field by field, use `{ ...fresh, devops:
{ ...fresh.devops, platformGuard: true } }` for that assertion instead).

The S2 classification test itself needs no change; it goes green once the field is in `JOB_KEY_FIELDS.devops`.

## Part 2: "two projects on the same remote are each checked once"

### What the test does (`apps/server/test/empty-repo.test.ts:286-304`)

1. `reset()` (truncates `runner_commands`, `desk_items`, deletes `project_environments`).
2. Creates project EMP and adds a repository with the same remote (`POST /api/projects/:id/repos`, 201).
3. `emptyCheck(project1, repo1)`: `from = r.received.length`, `POST .../environment/check`, then
   `nextCommand('env.ensure', from)` takes **the first `env.ensure` of any project** after `from`, and answers it with
   `emptyRepos: [{ repoId: repo1 }]`.
4. `emptyCheck(project2, repo2)` the same way.
5. `items(repoEmpty)` must have length 2; the sync then must queue exactly 2 `env.ensure`.

### Cause: test timing (the test answers the wrong project's check); the server is right

Adding the repository appends `ProjectRepoAdded`. The gateway handles it **asynchronously**, through the notifier
(`apps/server/src/runner-gateway/gateway.ts:542-556`: `matchRepos`, then `repos.rescan`, then `deliverPending`). The
test does not wait for that before step 3. `matchRepos` links repo2 to the workstation and calls `prepareNewProjects`
(`apps/server/src/runner-gateway/handlers.ts:1913-1954`): the fake runner has a sudo key (`setupCapable`), repo2 is newly
matched and project 2 has no `project_environments` row (reset deleted them, the project is new), so the server queues
an **`env.ensure` for project 2** with reason `repo_found` and delivers it. That is intended behaviour (a project
repository found on a workstation gets its environment prepared).

If that command reaches the fake runner after step 3 took `from` but before the manual `env.ensure` of project 1 (the
notifier and the HTTP request race), `emptyCheck(project1)` answers **project 2's** command with
`emptyRepos: [{repoId: repo1}]`. Then, in `applyEnvEnsureResult` / `syncEmptyRepoNotices`
(`apps/server/src/commands/workstation-setup.ts:430-558`):

- the answer is applied to project 2 (the project of the command): an item `(project 2, repo1)` is opened;
- project 1's own check is never answered: project 1 gets no item;
- step 4 answers project 2's manual check with `emptyRepos: [{repoId: repo2}]`: item `(project 2, repo2)` is opened
  and the "stale" rule resolves `(project 2, repo1)` (same project and workstation, repo not in the report).

Result: exactly **one** open item, `(project 2, repo2)`, so `expect(items).toHaveLength(2)` (line 297) fails with one
item. When the notifier wins the race before `from` is taken, or loses it until after project 1's command, the test
passes: hence "now and then".

Why it is not the server:

- `firstBranchEvents` (workstation-setup.ts:834-866) reads every open item on the same normalized remote in the
  reporting user's projects (`OPEN_EMPTY_ITEMS_SQL`), resolves each, and calls `recheckEnvironmentEvents` once per
  project, with reason `manual` (which skips the "already preparing" guard). Both `env.ensure` are inserted in one
  transaction, so `claimPendingCommands` hands out both or neither; the count after the sync can be 0 or 2, never 1.
  No de-duplication by remote exists on that path.
- The only way to get a single item is the mis-answered command above.

Secondary timing gap (same test, same fix): after the sync, `applyRepoSyncStatus` calls `deliver(...)`
(`apps/server/src/commands/repo-sync.ts:65`), which is fire-and-forget; `settle()` (barrier + notifier flush) does not
wait for it. Today the `requestReleaseFacts` call after it almost always gives it the time, but the assertion
`ensures() === before + 2` reads without waiting for the commands. The test should wait for both commands.

The builder must still reproduce this (loop the file) and post the observation; see "Evidence" below.

### Options

| Option | Effect | Verdict |
| --- | --- | --- |
| A. Raise the `waitFor` timeout / add a sleep | Does not touch the cause (the wrong command is picked, not a slow one) | Rejected (and forbidden by the card) |
| B. Change the server so adding a repository does not queue `repo_found` for a project that will be checked manually | Changes intended GWP-458/A-flow behaviour to suit a test | Rejected |
| C. Test waits for the side effects of adding the repository, matches each `env.ensure` to the project it checks, and waits for both re-checks after the sync | Removes the race at its cause; keeps every assertion exact | **Recommended** |

### Design (test only; `apps/server/test/empty-repo.test.ts`, describe "the first branch of an empty repository arrives by a sync (GWP-458)")

1. `emptyCheck(projectId, repoId)` (line 247): wait for the `env.ensure` **of that project**:

   ```ts
   const env = await r
     .waitFor('command', (c) => c.command === 'env.ensure' && (c.payload as any).projectId === projectId, 5000, from)
     .then(async (c) => { await r.barrier(); return c; });
   ```

   (Or give `nextCommand` an optional predicate; do not change the other callers' behaviour.)

2. In "two projects on the same remote are each checked once", right after the repository is added: take
   `const fromAdd = r.received.length` before the POST, then `await settle()` (the notifier flush runs the gateway's
   `ProjectRepoAdded` handling to the end: `matchRepos`, `prepareNewProjects`, `repos.rescan`, `deliverPending`), then
   wait for the server's own check of project 2:
   `await r.waitFor('command', (c) => c.command === 'env.ensure' && (c.payload as any).projectId === second, 5000, fromAdd)`.
   Comment it: adding the repository makes the server prepare project 2 on this workstation (`repo_found`); waiting for
   it here keeps it from being taken as another project's check. Leaving it unanswered is fine (the manual check of
   step 4 is answered; `manual` ignores the "preparing" state); answering it with the empty report for repo2 is fine
   too. Pick one and say which in the comment.

3. After `sendSync(w.repoId)`: wait for the actual condition, one re-check per project, then assert the exact count:

   ```ts
   const fromSync = r.received.length; // before sendSync
   await sendSync(w.repoId);
   const of = (projectId: string) =>
     r.waitFor('command', (c) => c.command === 'env.ensure' && (c.payload as any).projectId === projectId, 5000, fromSync);
   await Promise.all([of(w.projectId), of(second)]);
   await r.barrier();
   expect(await items(DESK_SUBKIND.repoEmpty)).toEqual([]);
   expect(ensures()).toBe(before + 2);
   ```

   Keep `expect(await items(DESK_SUBKIND.repoEmpty)).toHaveLength(2)` before the sync, and the repeated `sendSync(repo2)`
   with `expect(ensures()).toBe(before + 2)` after it (followed by a `barrier()`, which `sendSync` already does). Add an
   assertion that the two open items before the sync are one per project:
   `expect((await items(DESK_SUBKIND.repoEmpty)).map((i) => i.project_id).sort()).toEqual([w.projectId, second].sort())`.

No other test is changed or loosened. The GWP-476 describe (line 331) already flushes the notifier after adding its
repository in `beforeAll` and its runner B is a different connection, so it does not have this race; leave it.

No product code changes in part 2.

### Evidence the builder posts on the card thread

- Before the fix: loop the single file and record what a failure shows (which project's item is missing, and the
  `payload.projectId` of the `env.ensure` the first `emptyCheck` answered). Command, from `apps/server` with the
  Postgres the server suite uses:
  `for i in $(seq 1 20); do pnpm vitest run test/empty-repo.test.ts -t "two projects on the same remote" || echo "FAIL $i"; done`
  The race is timing dependent; it may not show locally. If it does not, say so and give the code path above as the
  cause. A temporary `console.log` of the answered command's `projectId` in `emptyCheck` (not committed) shows it.
- After the fix: the same loop over the whole file, 20/20 green, command and output posted.

## Follow-up (not in this card)

`syncEmptyRepoNotices` trusts the runner's `emptyRepos` repo ids without checking they are repositories of the command's
project (`payload.repos`). A real runner only reports the repositories it was asked about, so this is hardening only; it
is what let the mis-answered command open an item in project 2 for project 1's repository. Filed as a backlog
suggestion.

## Acceptance criteria mapping

| Criterion | Design |
| --- | --- |
| 'Runner tests' green on core CI | Part 1: `platformGuard` in `JOB_KEY_FIELDS.devops` makes the S2 classification test pass |
| 'Server tests (Postgres 18)' green on core CI | Part 2: the test no longer picks another project's `env.ensure` and waits for both re-checks |
| `devops.platformGuard` classified, by default in the key | In `JOB_KEY_FIELDS.devops` with a comment; no reason found to do otherwise |
| A test: guard A not reused for guard B / no guard, reused for identical guard | New test next to the `devops.origin` test, plus one row in the field-family table |
| Cause of the flaky test identified and stated in the thread; fix addresses it, not only a timeout | Cause: test timing (the asynchronous `repo_found` check of project 2 is answered as project 1's). Fix: match commands by project, wait for the repository add side effects and for both re-checks. No timeout changed |
| Still exactly two items, 20 in a row | Assertions kept exact (2 items, one per project; +2 checks; repeated sync +0); 20-run loop posted |
| No other test skipped, disabled or loosened | Only the GWP-458 test and its local helper change; the helper gets stricter |

## Risks

- Part 1: platform-project approvals recorded before the change ask once more (safe direction). No change for any other
  request: their keys are byte-identical.
- Part 2: if `prepareNewProjects` stops queueing on `repo_found` in the future, the wait in step 2 fails with a clear
  timeout; that is a real behaviour change worth noticing. If the builder prefers not to depend on it, wait on
  `repos.rescan` (always enqueued after `matchRepos`) instead and rely on the project filter in `emptyCheck`.
