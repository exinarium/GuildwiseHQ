# GWP-947: repository setup from the Desk when the repository exists but could not be added to the project

Base branch: `release/guildwise2.0`. Depends on GWP-939 (same fix for the bootstrap engine, landed). Repository: GuildwiseHQ.
Backlog items: ef5aa95e (repository setup failure), 86fd56ee (e2e toolchains folder), 2e87cbf4 (same fault in the
local path, added by the owner on the card thread, section 10).

## 0. Revision (assumption review after GWP-939 landed)

Checked against the landed commit `a75a41d98` (merge `c5e86a0dc`):

1. **Holds.** GWP-939 adds no savepoint helper. `apps/server/src/bootstrap/engine.ts` 448-478 writes
   `SAVEPOINT bootstrap_repo_row` / `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT` inline; `db/tx.ts` is unchanged and no
   `withSavepoint` exists anywhere in `apps/server/src`.
2. **Holds.** `packages/shared/src/bootstrap/words.ts` `failureText('created_not_added')`: title
   `${repo} exists, but Guildwise could not add it to the project.`, body
   `Try again: it is safe and does not make a second repository. If it happens again, ask Atlas to look.`
   The engine logs `warn` for an `HttpError` and `error` otherwise, as section 4.2 does.
3. **Holds.** GWP-939 touches only runner files, `bootstrap/engine.ts`, `shared/bootstrap/*` and tests; not
   `commands/repo-create.ts`, `commands/desk.ts` or `shared/src/events/repo.ts`.

Sections 1-9 are unchanged. **New: section 10**, the owner's addition on the card thread (backlog 2e87cbf4): the same
repair, words and Retry for `apps/server/src/commands/local-repo.ts` `applyLocalRepoCreateResult`, and the web badge
of a `repo_create_failed` alert must not say "not created".

## 1. Question

`applyRepoCreateResult` (`apps/server/src/commands/repo-create.ts`) adds the repository the runner created to the
project through `completeCreatedRepoIn`. When that add fails:

1. a SQL error aborts the whole transaction, so the failure events cannot be written either;
2. an error after `ProjectRepoAdded` was appended commits a half-done add next to a "failed" request;
3. the Desk alert says "Could not create repository NAME" / "Nothing was added", although the repository exists;
4. Retry sends `repo.create` to the runner again instead of adding the repository that already exists.

Also: `e2e/combined/support/host.ts` starts a runner that reads the computer's real toolchains folder.

## 2. Findings

### 2.1 The add and its failure today (`repo-create.ts` 626-700 on the base)

```ts
if (ok && r.ok && r.remoteUrl) {
  try { await completeCreatedRepoIn(ctx, tx, req, r.remoteUrl, {...}); return; }
  catch (err) { failure = `the repository was created but could not be added to the project: ${err.message}`; }
}
// DeskItemCreated (title 'Could not create repository NAME', body '...Nothing was added to project KEY...'),
// RepoCreateFailed, thread note 'Creating repository NAME failed: ...'
```

- `completeCreatedRepoIn` (482-546): looks for an existing `project_repos` row by normalized URL, else `addRepoIn`
  (`projects.ts` 1040: `repoAddedEvent` -> append `ProjectRepoAdded` -> `specifyStuckBugCards`), then appends
  `RepoCreateCompleted` + thread note, then `settleConversionIn` (may run `finishConversionIn`, which appends more
  events and can queue runner commands).
- Errors that can happen: `HttpError` from `repoAddedEvent` before any append (`invalid_remote_url`, `repo_exists`);
  SQL errors anywhere (the `ProjectRepoAdded` projection inserts into `project_repos`); `HttpError`s from
  `specifyStuckBugCards` / `finishConversionIn` **after** `ProjectRepoAdded` was appended.
- SQL error: Postgres puts the transaction in the aborted state; the catch's `ctx.store.append` fails with "current
  transaction is aborted", `withAppendTx` rolls back and `applyRepoCreateResult` throws. `RunnerHandlers
  .applyCommandResult` (`handlers.ts` 844-854) has already completed the command, so the request stays `approved` for
  ever: no alert, no Retry, the repository exists on GitHub.
- Error after the append: the catch records the failure, the transaction commits with `ProjectRepoAdded` (and maybe
  `CardUpdated`/`CardSpecified` of stuck bug cards) and `RepoCreateFailed` together. A later Retry finds the row by URL
  and links it, but meanwhile the project has a repository while its request says "failed, nothing was added".
- Nothing in the add path registers `afterCommit` callbacks (checked `addRepoIn`, `specifyStuckBugCards`,
  `settleConversionIn`). The event store's `pg_notify` inside a rolled-back savepoint is discarded by Postgres, and a
  gap in `events.seq` is already normal (the same pattern is used by `ceo/review.ts`, `spec-card.ts`,
  `merge-check-queue.ts`, `simulation/wipe.ts`). So a savepoint undoes the add cleanly.

### 2.2 Savepoint "helper" of GWP-939

The card asks to reuse GWP-939's savepoint helper. **GWP-939 does not add a helper** (confirmed on the landed code,
section 0). It writes the statements inline in `bootstrap/engine.ts`:

```ts
await tx.query('SAVEPOINT bootstrap_repo_row');
try { await ensureRepoRow(...); await tx.query('RELEASE SAVEPOINT bootstrap_repo_row'); }
catch (e) { await tx.query('ROLLBACK TO SAVEPOINT bootstrap_repo_row'); ... }
```

`db/tx.ts` has no savepoint function, and every other savepoint in the server is inline (7 places). So the way to meet
"use the GWP-939 pattern, no second savepoint implementation" is to write the same three inline statements here, not
a new helper.

### 2.3 Retry today

`retryRepoCreateIn` (568-619) finds the request by the `RepoCreateFailed` event of the alert, checks owner/admin and
`status='failed'`, needs a connected workstation of the user, appends `RepoCreateRetried` and queues `repo.create`
again. The runner answers the same request id from its record without `gh repo create`, so no second repository is
made today either, but the card requires that Retry after "created, not added" sends **no** create request to the
runner. The server can do it alone: the runner already told it the address. The failure event does not keep that
address today (`RepoCreateFailed` has only `requestId`, `error`, `alertDeskItemId`).

### 2.4 Wording

GWP-939 (shared `failureText`, code `created_not_added`):
- title `${repo} exists, but Guildwise could not add it to the project.`
- body `Try again: it is safe and does not make a second repository. If it happens again, ask Atlas to look.`

The Desk alert's button is "Retry", so the Desk words use "Retry" where GWP-939 says "Try again". The web shows the
alert's title and body as stored (`apps/web/src/pages/Desk.tsx` 1885). The subkind badge "Repository not created"
(`apps/web/src/lib/desk.ts` 111) is shared by all `repo_create_failed` alerts; the owner asked that it no longer says
"not created" for a failed add (section 10.3).

### 2.5 E2E host

`e2e/combined/support/host.ts` builds the host env from an allowlist plus fixed keys (`launch`, line 201-216, and the
CLI runner `runnerCli`, line 322-329). Neither sets `AOM_RUNNER_TOOLCHAINS_ROOT`, so the runner uses the default
(the real folder). `e2e/support/runner.ts` exports `runnerToolchainsDir(home) = ${home}-toolchains` and `runnerEnv`
sets it. `a-devops.spec.ts` runs `runnerCli(host, ['toolchain', 'approve', ...])`, so the CLI must read the same
folder as the host it talks to.

## 3. Options

### 3.1 Undoing only the add

| Option | For | Against |
|---|---|---|
| A. Inline `SAVEPOINT` / `RELEASE` / `ROLLBACK TO` around `completeCreatedRepoIn` (chosen) | Same as GWP-939 and the 6 other places; a SQL error and a late error both undo only the add; the failure is still written | Two more statements per result |
| B. New `withSavepoint` helper in `db/tx.ts` | Shorter call sites | A second savepoint implementation next to GWP-939's inline one (the card forbids it); refactoring the other places is out of scope |
| C. Run the add in its own transaction, the failure in another | No savepoint | Breaks the "request row lock + outcome in one transaction" rule; a crash between the two loses the failure again |

### 3.2 Retry after "created, not added"

| Option | For | Against |
|---|---|---|
| A. Keep the address on the failure event; Retry adds it on the server, no runner command (chosen) | No create request (AC); works with the computer offline; exactly one add (the existing-row check in `completeCreatedRepoIn`) | One optional field group on `RepoCreateFailed` |
| B. Re-queue `repo.create` as today (runner answers from its record) | No change | Fails the AC "send no new create request"; needs the computer online; a lost record goes back to GitHub |
| C. Store the address in `repo_requests.remote_url` on failure | Readable from the row | Projection change; `remote_url` on a failed row reads as "created" elsewhere; the event already identifies the alert |

## 4. Design

### 4.1 Shared event (`packages/shared/src/events/repo.ts`)

`RepoCreateFailed` gets optional fields (old events stay valid, the projection is unchanged):

```ts
defineEvent(
  'RepoCreateFailed',
  z.object({
    requestId: Id,
    error: z.string(),
    alertDeskItemId: Id.optional(),
    /** The repository exists (the runner made or reused it) but could not be added to the project: Retry adds this. */
    remoteUrl: z.string().optional(),
    localPath: z.string().optional(),
    existing: z.boolean().optional(),
  }),
),
```

### 4.2 `applyRepoCreateResult` (`apps/server/src/commands/repo-create.ts`)

Replace the try/catch and the single failure append with two cases. Sketch:

```ts
const alertId = randomUUID();
if (ok && r.ok && r.remoteUrl) {
  // The repository exists (the runner made or reused it). A failure to add it undoes only the add; the failure is
  // still recorded in this transaction, and Retry adds the same repository without asking the runner again.
  await tx.query('SAVEPOINT repo_create_add');
  try {
    await completeCreatedRepoIn(ctx, tx, req, r.remoteUrl, { localPath: r.localPath, existing: !!r.existing });
    await tx.query('RELEASE SAVEPOINT repo_create_add');
    return;
  } catch (err) {
    await tx.query('ROLLBACK TO SAVEPOINT repo_create_add');
    if (err instanceof HttpError) ctx.log.warn({ requestId, code: err.code }, 'repository was made but not added to the project');
    else ctx.log.error({ requestId, err }, 'repository was made but not added to the project');
    const why = err instanceof HttpError ? err.message : 'an internal error (the server log has the details)';
    await ctx.store.append(
      [
        alert(alertId, {
          title: `${req.name} exists, but Guildwise could not add it to the project`,
          body: `${req.name} exists (${r.remoteUrl}), but Guildwise could not add it to project ${req.project_key}: ${why}.\n\nRetry is safe: it adds the existing repository to the project and does not make a second repository. If it happens again, dismiss this and ask the agent that requested it to look.`,
        }),
        failed(alertId, `${req.name} exists but could not be added to the project: ${why}`, {
          remoteUrl: r.remoteUrl,
          ...(r.localPath ? { localPath: r.localPath } : {}),
          existing: !!r.existing,
        }),
        ...(await threadNote(
          tx,
          req.thread_id,
          `Repository ${req.name} exists (${r.remoteUrl}), but Guildwise could not add it to project ${req.project_key}: ${why}. Do not request it again: the project owner can retry from the desk, which adds the existing repository and creates nothing new.`,
          { repoRequestId: req.id },
        )),
      ],
      { tx },
    );
    return;
  }
}
// Nothing was made: the existing alert, words unchanged.
const failure = r.error ?? error ?? 'the repository could not be created';
await ctx.store.append([alert(alertId, { title: `Could not create repository ${req.name}`, body: `${failure}\n\nNothing was added to project ${req.project_key}. Once this is fixed, retry here (the same request is run again on your computer) or dismiss this and ask the agent to request it again.` }), failed(alertId, failure), ...threadNote(`Creating repository ${req.name} failed: ${failure}`)], { tx });
```

Notes for the builder:
- `alert(...)` / `failed(...)` are small local builders of the two existing `AppendInput`s (DeskItemCreated with the
  same subkind `repo_create_failed`, options Retry/Dismiss, `askedBy: system`; `RepoCreateFailed` with
  `error.slice(0, 4000)`). Keep the pre-create text **exactly** as today (an existing test matches the title, and
  `e2e/tests/intake.spec.ts` 509 matches "Could not create repository acme/e2e-new").
- Keep the `subkind` `repo_create_failed`: the desk's Retry routing (`desk.ts` 556-560, 709-712) depends on it.
- `why`: an `HttpError` message is written for users (e.g. "this repository is already added to the project"); a SQL
  or other error is logged, not shown (it can carry table and value details). Do not put `err.message` of a non-HttpError
  in the alert, the event or the thread.
- Use a fixed savepoint name; the block is not re-entered in one transaction. Import `HttpError` from `../errors.ts`.
- Remove the old `let failure` / "the repository was created but could not be added" text.
- `completeCreatedRepoIn`, `addRepoIn`, `settleConversionIn` are **not** changed.

### 4.3 `retryRepoCreateIn` (same file) and the desk caller

1. Read the failure event of the alert first, then the request:

```ts
const failedEv = await one(
  tx,
  `SELECT payload FROM events WHERE type='RepoCreateFailed' AND payload->>'alertDeskItemId' = $1 ORDER BY seq DESC LIMIT 1`,
  [item.id],
);
const req = failedEv && await one(tx, `SELECT r.*, p.key AS project_key, p.name AS project_name, p.working_branch
   FROM repo_requests r JOIN projects p ON p.id = r.project_id WHERE r.id = $1 FOR UPDATE OF r`, [failedEv.payload.requestId]);
```

   (or keep the current single query and add `payload` through a CTE; the rules stay: not found -> 404, owner/admin
   only -> 403, `status !== 'failed'` -> 409 `not_failed`.)
2. After those checks, when `failedEv.payload.remoteUrl` is set (the repository exists), add it on the server:

```ts
const made = failedEv.payload as { remoteUrl?: string; localPath?: string; existing?: boolean };
if (made.remoteUrl) {
  if (req.provider === 'local') return addMadeLocalRepoIn(ctx, tx, user, req, made); // section 10.2
  // The repository exists: add it to the project now. Nothing goes to the runner, so no computer needs to be online.
  await ctx.store.append(
    [{ streamId: streamId.repo(req.id), event: { type: 'RepoCreateRetried',
       payload: { requestId: req.id, by: user.id, workstationId: req.workstation_id } },
       actor: userActor(user.id), scope: projectScope(req.org_id, req.project_id) }],
    { tx },
  );
  await completeCreatedRepoIn(ctx, tx, req, made.remoteUrl, { localPath: made.localPath, existing: !!made.existing });
  return null;
}
if (req.provider === 'local') return retryLocalRepoIn(ctx, tx, user, req); // unchanged
// else: today's path (connected workstation, RepoCreateRetried, thread note, queue repo.create)
```

   - `RepoCreateRetried` keeps the audit trail and moves the row to `approved`; `RepoCreateCompleted` (from
     `completeCreatedRepoIn`) moves it to `created` in the same transaction. `req.workstation_id` is set (the request
     was approved for that workstation). Its thread note "... is creating it now" is **not** posted on this path;
     `completeCreatedRepoIn` posts "Repository NAME is ready ... was added".
   - If the add fails again, let it throw: the desk resolve transaction rolls back, the alert and the failed request stay
     as they were, the owner sees the error and can retry or dismiss. No savepoint needed here.
   - Exactly once: `completeCreatedRepoIn` links an existing row by normalized URL, so a repository added meanwhile by
     hand is not added twice; the failed add left no row (section 4.2).
3. Signature: `Promise<string | null>`. `desk.ts` 712 becomes
   `after.workstationToDeliver = (await retryRepoCreateIn(ctx, tx, user, item)) ?? undefined;` (same shape as the
   `repo_create` line above it). Update the doc comment of `retryRepoCreateIn` (it also names the old badge "Repository
   not created": say "the failed repository alert").
4. `resolveRepoCreateIn` (approval) is unchanged: at approval time nothing exists yet.

### 4.4 E2E support (`e2e/combined/support/host.ts`, tester's change)

- Import `runnerToolchainsDir` from `../../support/runner.ts` (the file already imports from it).
- In `launch`, add `AOM_RUNNER_TOOLCHAINS_ROOT: runnerToolchainsDir(home),` to the `Object.assign(env, {...})` block,
  before `...(o.extraEnv ?? {})` so a spec can still override it.
- In `runnerCli`, add `AOM_RUNNER_TOOLCHAINS_ROOT: runnerToolchainsDir(h.home),` so `toolchain approve` in
  `a-devops.spec.ts` reads the same folder as the host.
- The folder is not created (as in `runnerEnv`). Nothing else changes.

This file is under `e2e/**`: the builder does not edit it; the tester makes it in the Test stage (recorded as an E2E
change).

## 5. Tests

Server, extend `apps/server/test/repo-create.test.ts` in `describe('retrying a failed request from its alert')` (it
has `failedRequest`, `deskItems`, `threadBodies`, `projectRepos`, `nextCommand`; the test DB admin helper `q` can create
triggers as GWP-939's test in `bootstrap.test.ts` does). Use a helper that asks, approves and answers
`{ ok: true, remoteUrl: 'https://github.com/acme/newrepo.git', localPath: '/home/me/src/newrepo' }`.

1. **SQL error inside the add** (AC 1, 4): a `BEFORE INSERT ON project_repos` trigger raising for that `remote_url`
   (drop it in `finally`). Expect: request `failed`; an alert `repo_create_failed` with title
   `acme/newrepo exists, but Guildwise could not add it to the project`, body containing
   `acme/newrepo exists (https://github.com/acme/newrepo.git)`, `could not add it to project TOY`, `Retry is safe`,
   not matching `/Could not create|Nothing was added/`, and not containing the trigger's message; a thread note
   "exists ... could not add it"; **zero** `ProjectRepoAdded` events with that `remoteUrlNormalized`, zero
   `RepoCreateCompleted`; the `RepoCreateFailed` payload has `remoteUrl`; `projectRepos()` length unchanged.
2. **Error after `ProjectRepoAdded` was appended** (AC 2, 4): a `BEFORE INSERT ON events` trigger raising when
   `NEW.type = 'RepoCreateCompleted'` (the add's `ProjectRepoAdded` insert has then already happened in the savepoint).
   Expect the same as case 1, in particular no `ProjectRepoAdded`/`RepoCreateCompleted` event and no `project_repos`
   row for the URL. (Optionally an `HttpError` case: `remoteUrl: 'not a remote'` -> body names the
   `remote URL must include a host and a path` reason.)
3. **Retry after case 1 and after case 2** (AC 6): drop the trigger, count `runner_commands` of type `repo.create`
   and `r.received.length`, resolve the alert `approved` -> 200. Expect: no new `repo.create` command row and no new
   `command` frame to the fake runner; request `created`; exactly one `project_repos` row and exactly one
   `ProjectRepoAdded` and one `RepoCreateCompleted` for the URL; one `RepoCreateRetried`; the alert gone from the open
   desk items; thread "is ready ... was added". Also: retry with the runner hung up (`hangUp(r)`) still succeeds
   (no workstation needed on this path). A second resolve of the same alert -> 409 `not_failed` (status is `created`).
4. **Regression** (AC 5): the existing "a failure goes back to the desk ..." test keeps its exact title; add
   `expect(alert.body).toContain('Nothing was added to project TOY')`. The existing retry tests (re-queue the same
   command, no workstation -> 409, old alert, acknowledged alert, dismiss) stay green unchanged: they fail before
   creation. The happy path tests stay unchanged.
5. `apps/server/test/repo-create-retry.test.ts`: optionally add the rebuild check for case 1 + retry
   (`rebuildProjections` reproduces `repo_requests`).
6. `packages/shared`: no test needed for the optional fields beyond the server tests; the shared suite must pass.
7. Local path and web badge: section 10.4.

Run the full `apps/server` suite (needs the test Postgres, as today), `packages/shared` and the `apps/web` unit suite
(badge text). E2E (tester): run `e2e/combined/specs/a-devops.spec.ts` after the host change and check the host env has
`AOM_RUNNER_TOOLCHAINS_ROOT=<home>-toolchains`.

## 6. Acceptance criteria to design

| AC | Where |
|---|---|
| SQL error in the add rolls back only the add; failure + desk/thread note committed; no ProjectRepoAdded | 4.2 savepoint; test 1 |
| Error after ProjectRepoAdded leaves no partial add; failure recorded | 4.2 savepoint; test 2 |
| Savepoint as GWP-939, no second implementation | 2.2, 4.2 inline statements as in `engine.ts` of GWP-939 (it has no helper, section 0) |
| True words after creation; not "Could not create"/"Nothing was added" | 4.2 new title/body/thread note; tests 1, 2 |
| Pre-create failure keeps "Could not create repository NAME" | 4.2 second branch unchanged; test 4 |
| Retry adds the existing repository once, no runner create, no duplicates | 4.1 address on the event; 4.3 server-side add; test 3 |
| host.ts sets AOM_RUNNER_TOOLCHAINS_ROOT like runnerEnv | 4.4 (tester) |
| New tests and full server suite | section 5 |
| Owner addition (2e87cbf4): local path same repair, words, Retry, with a test | 10.1, 10.2; tests 10.4 L1-L4 |
| Owner addition: web badge does not say "not created" for a failed add | 10.3; test 10.4 W1 |

## 7. Risks

- **Seq gaps / notify**: events rolled back with the savepoint leave a `seq` gap and their `pg_notify` is dropped by
  Postgres; both already happen with the other savepoints in the server.
- **Conversion waiting on this request**: after the failure the request is `failed`, so `settleConversionIn` keeps the
  conversion waiting (as today). The server-side Retry calls it once through `completeCreatedRepoIn`.
- **Local clone on the computer**: the runner already cloned the repository at `localPath`; the server-side Retry
  records the same `localPath` in `RepoCreateCompleted`, exactly what the first answer would have recorded.
- **Old failure events** have no `remoteUrl`: their Retry takes today's runner path (correct, nothing to add).
- **Secrets**: `remoteUrl` is the same value `RepoCreateCompleted` already stores; no token is added.
- **Merge with GWP-939**: landed; it does not touch `repo-create.ts`, `desk.ts`, `events/repo.ts` or `local-repo.ts`.
- **Local computer removed before Retry** (section 10.2): the server-side add binds the repository to
  `req.workstation_id`; if that computer is no longer one of the user's active computers, Retry refuses with the
  existing `localComputer` error (the code lives there; nothing can be added for a computer that is gone).

## 8. Out of scope / follow-up

- None left from the first version: the local path and the badge are now in section 10.

## 9. Assumptions about GWP-939 (checked after it landed: all hold, section 0)

1. GWP-939 adds no savepoint helper; it writes `SAVEPOINT` / `RELEASE SAVEPOINT` / `ROLLBACK TO SAVEPOINT` inline in
   `apps/server/src/bootstrap/engine.ts`. **Holds.**
2. GWP-939's words are `<repo> exists, but Guildwise could not add it to the project.` and
   `Try again: it is safe and does not make a second repository.` **Holds** (the body goes on with "If it happens
   again, ask Atlas to look.").
3. GWP-939 does not change `apps/server/src/commands/repo-create.ts`, `commands/desk.ts` or
   `packages/shared/src/events/repo.ts`. **Holds.**

## 10. Owner addition: the local path and the web badge (backlog 2e87cbf4)

The owner asked on the card thread (2027-01-02) to cover the same fault in the local path, with the same repair, the
same true words and a test, and that the web badge of a failed add must not say the repository was not created.

### 10.1 `applyLocalRepoCreateResult` (`apps/server/src/commands/local-repo.ts` 167-263)

Today: `addRepoIn(..., { localWorkstationId })` + `RepoCreateCompleted` in a try without a savepoint; the catch sets
`failure = 'the repository was created but could not be added to the project: <err.message>'` and then appends the
"Could not create repository NAME" / "Nothing was added to project KEY. Retry here and the same request runs again on
your computer." alert. Same two faults as 2.1 (SQL error aborts the transaction; a late error commits a half add), same
wrong words, and Retry sends `repo.create_local` again. There is no thread note on this path (the request comes from
project creation, not from an agent thread) and no conversion settle.

Change:

1. Move the add into a new exported function in `local-repo.ts`, used by the result and by Retry:

```ts
/** Adds a repository the computer made (or already had) to the project, bound to that computer. */
export async function completeLocalRepoIn(
  ctx: Ctx, tx: Tx, req: Row, workstationId: string,
  made: { remoteUrl: string; localPath?: string; existing?: boolean },
): Promise<void> {
  const repoId = await addRepoIn(ctx, tx, { id: req.project_id, org_id: req.org_id },
    { name: req.name, remoteUrl: made.remoteUrl, workingBranch: req.working_branch || 'main' } as never,
    userActor(req.requested_by_user_id), { localWorkstationId: workstationId });
  await ctx.store.append([{ streamId: streamId.repo(req.id), event: { type: 'RepoCreateCompleted', payload: {
    requestId: req.id, remoteUrl: made.remoteUrl, ...(made.localPath ? { localPath: made.localPath } : {}),
    projectRepoId: repoId, existing: !!made.existing } }, actor: SYSTEM_ACTOR, scope: projectScope(req.org_id, req.project_id) }], { tx });
}
```

2. In `applyLocalRepoCreateResult`, when `ok && r.ok && r.remoteUrl`: `SAVEPOINT local_repo_add`, call
   `completeLocalRepoIn`, `RELEASE`, return; on catch `ROLLBACK TO SAVEPOINT local_repo_add`, log (`warn` for
   `HttpError`, `error` otherwise, as 4.2), and append:
   - `DeskItemCreated`, subkind `repo_create_failed`, options Retry/Dismiss (unchanged), title
     `${req.name} exists, but Guildwise could not add it to the project`, body
     `${req.name} exists on your computer${r.localPath ? ` (${r.localPath})` : ''}, but Guildwise could not add it to project ${req.project_key}: ${why}.\n\nRetry is safe: it adds the existing repository to the project and does not make a second repository. If it happens again, dismiss this and ask Atlas to look.`
   - `RepoCreateFailed` with `error: '${req.name} exists but could not be added to the project: ${why}'` and
     `remoteUrl`, `localPath` (when set), `existing` (the 4.1 fields).
   - `why` as in 4.2 (HttpError message, else the generic internal-error text; never SQL text).
   The query selecting `req` adds nothing (it already has `project_key`, `working_branch`, `requested_by_user_id` via
   `r.*`).
3. The pre-create failure branch keeps its title and body **exactly** (`Could not create repository NAME` /
   `... Nothing was added to project KEY. Retry here and the same request runs again on your computer.`). Remove the
   old `let failure` reassignment.

### 10.2 Retry of a local request whose repository exists

In `retryRepoCreateIn` (4.3 step 2), when the failure payload has `remoteUrl` and `req.provider === 'local'`, call a
new `addMadeLocalRepoIn(ctx, tx, user, req, made)` in `local-repo.ts`:

```ts
/** Retry after "made on the computer, not added": add it on the server; nothing is sent to the computer. */
export async function addMadeLocalRepoIn(ctx, tx, user, req, made): Promise<null> {
  await localComputer(tx, user.id, req.workstation_id); // still the caller's active computer that keeps code
  await ctx.store.append([{ streamId: streamId.repo(req.id), event: { type: 'RepoCreateRetried',
    payload: { requestId: req.id, by: user.id, workstationId: req.workstation_id } },
    actor: userActor(user.id), scope: projectScope(req.org_id, req.project_id) }], { tx });
  await completeLocalRepoIn(ctx, tx, req, req.workstation_id, made);
  return null;
}
```

- `localComputer` is the same check `retryLocalRepoIn` does today (the repository is bound to that computer, so it
  must still be the user's active code-keeping computer); it does **not** need the computer connected and sends
  nothing to it.
- No `repo.create_local` command, no duplicate `ProjectRepoAdded` (the failed add left no row; a second resolve gets
  409 `not_failed`).
- A failure without `remoteUrl` keeps `retryLocalRepoIn` unchanged.

### 10.3 Web badge (`apps/web/src/lib/desk.ts` 111)

`repo_create_failed: 'Repository not created'` -> `repo_create_failed: 'Repository setup failed'`. True for both a
refused create and a failed add; the subkind, the Retry button and the desk routing stay. Update
`apps/web/src/test/desk.test.tsx` 156 to the new label. No e2e spec matches the old label (checked `e2e/`). A second
subkind (e.g. `repo_add_failed`) was rejected: `desk.ts` 556-560/709-712 and the web's Retry button key on
`repo_create_failed`, so it would widen the change for no gain.

### 10.4 Tests for the addition

`apps/server/test/local-repo.test.ts` (it has a connected fake runner with `local-repo:1` and the `q` admin helper).
Use a new project key per case and answer `repo.create_local` with
`{ ok: true, remoteUrl: '/data/local-origins/<slug>.git', localPath: '/repos/<slug>' }`.

- **L1 SQL error in the local add**: `BEFORE INSERT ON project_repos` trigger raising for that `remote_url` (drop in
  `finally`). Expect request `failed`, no `project_repos` row, no `ProjectRepoAdded`/`RepoCreateCompleted` for it, an
  alert titled `<name> exists, but Guildwise could not add it to the project`, body with `exists on your computer`,
  `Retry is safe`, not `/Could not create|Nothing was added/`, not the trigger text; `RepoCreateFailed.remoteUrl` set.
- **L2 error after `ProjectRepoAdded`**: `BEFORE INSERT ON events WHEN NEW.type='RepoCreateCompleted'` trigger. Same
  expectations as L1.
- **L3 Retry after L1 and after L2**: drop the trigger, resolve the alert `approved` -> 200: request `created`, one
  `project_repos` row with `local_workstation_id` = the workstation, one `ProjectRepoAdded`, no new
  `repo.create_local` command row or frame.
- **L4 regression**: an answer `{ ok: false, error: 'disk full' }` still gives `Could not create repository <name>` and
  `Nothing was added to project <KEY>`; its Retry still queues `repo.create_local` (today's behaviour).
- **W1** `apps/web/src/test/desk.test.tsx` 156: label `Repository setup failed`.
