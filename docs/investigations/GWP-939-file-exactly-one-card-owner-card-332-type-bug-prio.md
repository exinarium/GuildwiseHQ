# GWP-939: a created repository that could not be added to the project, and a retry for an organization owner

Base branch: `release/guildwise2.0`. Builds on GWP-932 (same files). Repository: GuildwiseHQ.

## 1. Question

Two faults around creating a repository:

1. **Server, bootstrap engine.** When the runner has created (and cloned) the repository but the server cannot add it to
   the project (`ensureRepoRow` throws), the step fails as `create_refused` and the page says
   "NAME was not created. Nothing was changed." That is false.
2. **Runner, repo create and move.** Try again with an existing empty repository (or our own clone) whose owner is the
   organization the request named is refused as `repo_exists_other`, because the owner is only compared with the
   signed-in login.

## 2. Findings

### 2.1 Fault 1 (server)

- `apps/server/src/bootstrap/engine.ts`, `applyBootstrapStepResult`, block `key === 'repository'` (lines 438-466 on the
  base): for `github` and `local` repositories the runner's answer carries `remoteUrl`; the server then calls
  `ensureRepoRow`. Its `catch` turns every `HttpError` into `BootstrapStepFailed { code: 'create_refused', facts: {} }`;
  any other error is re-thrown.
- `ensureRepoRow` -> `addRepoIn` -> `repoAddedEvent` (`apps/server/src/commands/projects.ts` ~986) can throw
  `invalid_remote_url` (via `assertRemoteUrl` or a URL without a path) and `repo_exists`. `addRepoIn` then appends
  `ProjectRepoAdded` and runs `specifyStuckBugCards`; a failure there happens after the append, inside the same
  transaction.
- A non-`HttpError` (for example a SQL error) is re-thrown out of `withAppendTx`: the transaction rolls back, but
  `RunnerHandlers.applyCommandResult` (`runner-gateway/handlers.ts:881`) has already completed the command, so the step
  stays `running` with nothing that moves it on. This is the same fault seen from the other side: the repository exists
  and the user gets no truthful state. It is fixed by the same change (section 4.2).
- The words come from `failureText` in `packages/shared/src/bootstrap/words.ts`; the server DTO
  (`apps/server/src/bootstrap/dto.ts:49`) renders title and body, and the web page shows the DTO text as it is. **No web
  component needs a change** (the planner's open point): `apps/web` has no per-code wording for bootstrap failures, and
  no E2E spec checks "was not created" for the repository step.
- Retry path: `retryStep` moves the failed step back to `waiting` with `attempt + 1`; `advanceOnce` queues
  `bootstrap.step` again with the same `jobId`. On the runner the repository step calls `RepoCreator.run` (GitHub) or
  the local creator with `requestId = jobId`. Both keep a record per request (`repo-<requestId>.json`) written only on
  success, and answer a request already done from it. So after "created, not added" the retry returns the same
  `remoteUrl` **without any `gh repo create`**, and the server adds the row. Nothing new is needed on this path; it only
  needs a test. When the record is gone (another computer, a wiped data folder), the runner finds the repository with
  `gh repo view` and goes through the reuse check of fault 2; with an organization owner that is exactly what fails
  today.
- `apps/server/src/commands/repo-create.ts` (the approved repository setup from the Desk, not bootstrap) already says
  "the repository was created but could not be added to the project" in the desk body. Its `retryRepoCreateIn`
  re-queues the same request id (same runner idempotency). It is not part of this fault and is left unchanged (see
  section 8, follow-up).

### 2.2 Fault 2 (runner)

- `apps/runner/src/repo/create.ts` (`RepoCreator.create`, `gh repo view NAME --json url,sshUrl,isEmpty,owner`, then
  `mine = owner.login == login`) and `apps/runner/src/repo/move.ts` (`RepoMover.moveLocked`, same view, `ours = ...`).
  A repository under an organization never equals the login, so it is refused even when the account may push to it and
  it is empty.
- The owner the request names is the owner part of the resolved full name (`resolveCreateName` fills the default owner
  for a bare name). Before any gh call it has already passed `repoLimit('create', ...)`, which only allows the default
  owner (or, in limit mode `all`, an owner from the host's owner list). So "the owner this request named" is already
  bounded by the access record.
- gh 2.107.0 (the pinned version; GWP-932's fixture `apps/runner/test/fixtures/gh-2.107.0-json-fields.json`) has
  `viewerPermission` among the `repo view` JSON fields. It is GitHub's GraphQL `Repository.viewerPermission`
  (`RepositoryPermission`: `ADMIN`, `MAINTAIN`, `WRITE`, `TRIAGE`, `READ`, or null). Push access means `ADMIN`,
  `MAINTAIN` or `WRITE`.
- GWP-932 (branch built, not yet merged) changes these same blocks: it adds a retry rule after the owner check
  (`if (v.isEmpty && underDefaultOwner(p.name)) note(...)`), so once the owner check lets an organization repository
  through, the repository is recorded as created by Guildwise before the clone. That is what makes the clone pass the
  credential helper under the limit "Only repositories Guildwise creates". Our change only widens the owner test; the
  GWP-932 rule then applies unchanged.

## 3. Options

### 3.1 Fault 1: which outcome

| Option | For | Against |
|---|---|---|
| A. New code `created_not_added` (chosen) | Own words; `create_refused` keeps its meaning; tests can check the code | One more entry in the shared code list |
| B. Reuse GWP-932's `created_not_copied` | No new code | Wrong words: the repository *was* copied to the computer |
| C. Map to `internal` | No new code | Generic text; does not say Try again is safe or that the repository exists |

### 3.2 Fault 1: how to catch

| Option | For | Against |
|---|---|---|
| A. `SAVEPOINT` around `ensureRepoRow`, catch any error (chosen) | A half-added row (append done, then a later throw) is undone; a SQL error no longer leaves the step stuck in `running`; one path for every cause | Two more SQL statements per repository step |
| B. Keep `catch (HttpError)` only, change the code | Smallest diff | A non-HttpError still leaves the step running for ever; a failure after the append commits a half-done add |

The savepoint pattern already exists in the server (`apps/server/src/ceo/review.ts` ~628: `SAVEPOINT` / `RELEASE` /
`ROLLBACK TO SAVEPOINT` around a command that appends events).

### 3.3 Fault 2: how to ask GitHub

| Option | For | Against |
|---|---|---|
| A. Separate `gh repo view NAME --json viewerPermission`, only when the owner is the named owner and not the login (chosen) | Login path unchanged (no extra call, same JSON); a failed question is its own, fail-closed step (AC: "query fails -> repo_exists_other"); one shared helper | One more gh call in the organization case only |
| B. Add `viewerPermission` to the first `repo view` | One call | Changes the login path's call; a failed view is "could not check" (`internal`), not `repo_exists_other`, so AC 6 reads differently |
| C. `gh api repos/O/N --jq .permissions.push` | REST answer is a boolean | `--jq` output parsing; the field-check test only covers `--json`; REST `permissions` is absent for some token types |
| D. Infer from owner list / org membership | No call | Forbidden by the card ("do not guess") |

## 4. Design

### 4.1 Shared (`packages/shared`)

`src/bootstrap/errors.ts`: add `'created_not_added'` to `BOOTSTRAP_ERROR_CODES`, next to GWP-932's
`'created_not_copied'`. Only the server sends it; do **not** add it to the runner's `FAIL_CODES`.

`src/bootstrap/words.ts`, `failureText`, next to `created_not_copied`:

```ts
case 'created_not_added':
  return {
    title: `${repo || 'The repository'} exists, but Guildwise could not add it to the project.`,
    body: 'Try again: it is safe and does not make a second repository. If it happens again, ask Atlas to look.',
  };
```

(`repo` is `facts.repoFullName ?? spec name`, as for the other codes.) The words have neither "was not created" nor
"Nothing was changed". Keep the `create_refused` case exactly as it is.

### 4.2 Server (`apps/server/src/bootstrap/engine.ts`)

Replace the `try/catch` around `ensureRepoRow` in `applyBootstrapStepResult` (the `key === 'repository'` block):

```ts
// The runner made the repository (it answered with its address): a failure to add it to the project says so, and
// Try again is safe (the runner answers the same request from its record, no second repository).
await tx.query('SAVEPOINT bootstrap_repo_row');
try {
  await ensureRepoRow(ctx, tx, job, { name: repoNameOf(spec), remoteUrl: r.remoteUrl }, spec.repository.kind === 'local');
  await tx.query('RELEASE SAVEPOINT bootstrap_repo_row');
} catch (e) {
  await tx.query('ROLLBACK TO SAVEPOINT bootstrap_repo_row');
  if (e instanceof HttpError) ctx.log.warn({ jobId, code: e.code }, 'bootstrap repository was made but not added to the project');
  else ctx.log.error({ jobId, err: e }, 'bootstrap repository was made but not added to the project');
  const facts: BootstrapFacts = {};
  if (r.facts.repoFullName) facts.repoFullName = r.facts.repoFullName;
  if (e instanceof HttpError) facts.httpCode = e.code.slice(0, 40);
  await ctx.store.append(
    [ev(job, 'BootstrapStepFailed', { step: key, attempt, code: 'created_not_added', facts })],
    { tx },
  );
  return true;
}
```

Notes for the builder:
- `create_refused` is no longer emitted anywhere in `engine.ts`. It stays for the runner's refusals before anything was
  made (`gh repo create` refused), which reach the server through `r.ok === false` and are stored as they come (the
  `if (!r.ok)` branch above is unchanged).
- The `!r.remoteUrl -> internal` branch, the `existing` repository path in `advanceOnce` and `failNext`/`mapHttp`
  stay as they are (nothing was created by us there).
- Check the type of `r.facts` (from `BootstrapStepResultSchema`); `repoFullName` is already a valid
  `BootstrapFacts` key (max 200). Facts stay codes only: never put `e.message` in them (the "never stores free text"
  test must still pass).
- `retryStep` needs no change (section 2.1).

### 4.3 Runner: one shared owner check

New file `apps/runner/src/repo/gh-reuse.ts` (next to GWP-932's `gh-repo-id.ts`, same style: takes the caller's `gh`
function, so create and move keep their own private/system gh choice):

```ts
/** GitHub's permissions that allow a push (`viewerPermission` of `gh repo view`). */
const PUSH = new Set(['ADMIN', 'MAINTAIN', 'WRITE']);

/**
 * Whether an existing GitHub repository's owner lets this request reuse it: the signed-in login (as before), or the
 * owner this request named when GitHub says the signed-in account may push to the repository. Asks GitHub; an error or
 * a missing answer is no (fail closed). The caller still requires an empty repository or its own clone.
 */
export async function ownerMayReuse(
  gh: (args: string[]) => Promise<{ exitCode?: number | undefined; stdout?: unknown }>,
  o: { fullName: string; owner: string | undefined; login: string },
): Promise<boolean> {
  const owner = o.owner?.toLowerCase();
  if (!owner) return false;
  if (owner === o.login.toLowerCase()) return true;
  const named = o.fullName.split('/')[0]?.toLowerCase();
  if (!named || owner !== named) return false;
  try {
    const r = await gh(['repo', 'view', o.fullName, '--json', 'viewerPermission']);
    if (r.exitCode !== 0) return false;
    const v = JSON.parse(String(r.stdout ?? '')) as { viewerPermission?: unknown };
    return typeof v.viewerPermission === 'string' && PUSH.has(v.viewerPermission.toUpperCase());
  } catch {
    return false;
  }
}
```

Keep the gh arguments as one array literal with `'--json'` and the literal `'viewerPermission'`: GWP-932's
`gh-json-fields.test.ts` scans array literals with `'--json'` in `apps/runner/src` and checks the fields against the
gh 2.107.0 list, so the new call is covered by it automatically.

`create.ts` (`RepoCreator.create`, the `view.exitCode === 0` branch):

```ts
const mine = await ownerMayReuse((a) => this.gh(a), { fullName: p.name, owner: v.owner?.login, login });
if (!(mine && (v.isEmpty || (await this.isOurClone(target, [v.url, v.sshUrl])))))
  return { ok: false, error: `...unchanged...`, code: 'repo_exists_other' };
```

`move.ts` (`RepoMover.moveLocked`):

```ts
const ours = await ownerMayReuse((a) => this.gh(a), { fullName, owner: v.owner?.login, login });
if (!(ours && (v.isEmpty || this.ourTarget(p.remoteUrlNormalized) === fullName.toLowerCase())))
  return { ok: false, step: 'create', error: `...unchanged...` };
```

- `p.name` / `fullName` is the resolved full name (after `resolveCreateName`), so the named owner is the default owner
  for a bare name, or the owner written in the request.
- Keep the error texts as they are (a runner test and a server test match them); the user sees the shared words of
  `repo_exists_other`.
- Keep GWP-932's `underDefaultOwner` noting right after the check as it lands; it now also records an empty
  organization repository under the default owner, which is what lets the clone pass the limit "Only repositories
  Guildwise creates".
- The forge path (`createViaForge`) and the local creator are untouched.

## 5. Tests (map to the acceptance criteria)

### 5.1 Shared: `packages/shared/test/bootstrap.test.ts`
- Add `'created_not_added'` to the "every code has a title and a body" list.
- New: `failureText('created_not_added', { repoFullName: 'acme/shop' }, ...)` mentions `acme/shop`, "could not add it to
  the project" and "Try again"; does not match `/was not created|Nothing was changed/`. (AC 1)
- `create_refused` words unchanged (exact text). (AC 2)

### 5.2 Server: `apps/server/test/bootstrap.test.ts` (extend; it uses the test Postgres and the fake runner)
1. **Created, not added** (AC 1): start a job, make the add fail, answer `repository` with
   `{ ok: true, remoteUrl: 'https://github.com/acme/<x>', facts: { repoFullName: 'acme/<x>' } }`. Expect step `failed`,
   `error_code = 'created_not_added'` (not `create_refused`), DTO text contains the name, "could not add it to the
   project" and "Try again", not "was not created" / "Nothing was changed"; no `project_repos` row.
   How to make the add fail: a temporary trigger on `project_repos` that raises for that name
   (`CREATE FUNCTION ... RAISE EXCEPTION`, `CREATE TRIGGER ... BEFORE INSERT`), dropped after the case. This also proves
   a non-HttpError is caught and the step does not stay `running`. Add one HttpError case too, e.g. a `remoteUrl` that
   `assertRemoteUrl` refuses (a local path such as `/srv/x.git` when the test config does not allow local remotes;
   check `allowLocalRemotes` in the test world) -> `created_not_added` with `httpCode: 'invalid_remote_url'`.
2. **Refusal before anything was made** (AC 2): answer `repository` with `{ ok: false, code: 'create_refused', facts: {} }`
   -> `error_code = 'create_refused'` and the existing title/body. (The "never stores a free-text error" case already
   sends this; add the wording assertion there or in a new case.)
3. **Retry adds once** (AC 3): after case 1, drop the trigger, `POST .../steps/repository/retry`, answer attempt 2 with
   the same `remoteUrl` -> step `done`, exactly one `project_repos` row for that URL, the next step runs.

### 5.3 Runner: `apps/runner/test/repo-create.test.ts` and the move tests (`apps/runner/test/local-repo.test.ts`, where GWP-932 put the RepoMover cases)

Fake gh (the shell fake, after GWP-932's `ghJsonFieldCheckSh()` line, which already refuses unknown fields): in the
`"repo view"` case, when the arguments contain `viewerPermission`, print `{"viewerPermission":"<perm>"}` from
`$D/$K.perm` (empty string when the file is absent), or exit 1 with `HTTP 502` when `$D/fail-perm` exists; otherwise
print today's JSON. Owner comes from `$D/$K.owner` as today; use owner `acme` with request name `acme/...` and login
`octo`.

Cases, each for create **and** move (AC 4-9):
- a. empty repo, owner `acme` = named owner, perm `WRITE` (also one with `ADMIN`) -> accepted (`existing: true`), no
  `repo create` in the call log. (AC 4)
- b. non-empty repo that is our own clone (create: clone folder with that origin; move: the remembered target of an
  earlier try), owner `acme`, perm `WRITE` -> accepted. (AC 5)
- c. same, perm `READ` / `TRIAGE` / empty -> `repo_exists_other` (create) / `step: 'create'` refusal (move), nothing
  cloned or pushed. (AC 6)
- d. `fail-perm` -> refused the same way. (AC 6)
- e. owner `someone-else` with request `acme/...` (owner neither login nor named) -> refused, and the call log has **no**
  `viewerPermission` call. (AC 7)
- f. non-empty, not our clone, owner `acme`, perm `ADMIN` -> refused. (AC 8)
- g. owner = login `octo`: accepted as today and the call log has no `viewerPermission` call; the existing cases keep
  passing unchanged. (AC 9)
- With a bound access record (limit `created`, default owner `acme`): case a records `acme/<name>` as created (GWP-932
  rule) before the clone.
- Retry after "created, not added" (AC 3, runner side): the existing "is idempotent" case covers one create per request;
  add one where the record file is deleted and the empty repository belongs to `acme` with `WRITE`: accepted, still one
  `repo create` in total.
- Optional: a unit file for `ownerMayReuse` with a function fake (login match without a call, owner mismatch without a
  call, each permission value, non-zero exit, bad JSON, missing field).

### 5.4 Suites (AC 10)
Run `apps/runner`, `apps/server` and `packages/shared` unit suites in full (the server suite needs the test Postgres, as
it does today). GWP-932's `gh-json-fields.test.ts` must pass with the new call.

## 6. Acceptance criteria to design

| AC | Where |
|---|---|
| 1 created but not added -> own outcome and true words | 4.1 `created_not_added` words; 4.2 savepoint catch; tests 5.1, 5.2-1 |
| 2 refusal before creation stays `create_refused` | runner codes untouched, `!r.ok` branch untouched; tests 5.1, 5.2-2 |
| 3 Try again reuses, adds once, no second repository | runner record per `jobId` (existing) + 4.3 for a lost record; tests 5.2-3, 5.3 retry case |
| 4 org-owned empty repo with push permission accepted (create and move) | 4.3 `ownerMayReuse` in both; tests a |
| 5 org-owned own clone accepted | 4.3 (clone rule unchanged); tests b |
| 6 permission from GitHub; no push or failed query -> refused | `viewerPermission` query, fail closed; tests c, d |
| 7 other owner refused | named-owner comparison before any query; test e |
| 8 non-empty foreign repo refused even with push | empty-or-clone rule unchanged; test f |
| 9 login path unchanged | login short-circuit, no extra call; test g and existing cases |
| 10 strict fake gh, full suites | GWP-932 strict fake + field AST test; 5.4 |

## 7. Risks

- **Savepoint and the event store.** Events appended inside the savepoint are rolled back with it. If `ctx.store.append`
  or `addRepoIn` registers `afterCommit` callbacks, those still run after the commit; check `addRepoIn` /
  `specifyStuckBugCards` for `afterCommit` and, if any are there, make sure they are harmless when the row is absent
  (they should be: the review.ts savepoint relies on the same). Use a fixed savepoint name; the block is not re-entered
  in one transaction.
- **A repository renamed or transferred on GitHub.** `gh repo view` follows the redirect and reports the new owner; if
  that is not the named owner nor the login the repository is refused, which is the safe answer.
- **Limit mode `all` with an owner from the owner list that is not the default owner.** Accepted when empty and
  pushable; GWP-932's noting only applies to the default owner, but mode `all` allows every repository anyway.
- **Merge with GWP-932.** Both cards edit the same lines of `create.ts`, `move.ts`, `errors.ts`, `words.ts` and the
  same tests. Build on GWP-932 as merged; the change here is a small edit of the owner test only.
- **Other open cards** (GWP-933/935/936, bootstrap-setup group) may touch `words.ts`; a conflict there is a list of
  `case` entries and resolves by keeping both.

## 8. Out of scope / follow-up

- `apps/server/src/commands/repo-create.ts` `applyRepoCreateResult` (the Desk flow, not bootstrap) catches the add
  failure without a savepoint, so a SQL error there makes the failure append fail too, and its desk title still says
  "Could not create repository". Suggested as a backlog item; not needed for this card's criteria.

## 9. Assumptions about unlanded dependencies (GWP-932)

Read from the GWP-932 branch (built, in test; not yet merged on `release/guildwise2.0`):

1. GWP-932 adds `created_not_copied` to `BOOTSTRAP_ERROR_CODES` and its words in `failureText`; the runner's `asCode`
   falls back to `internal`. If wrong: add `created_not_added` to the list on its own; nothing else changes.
2. GWP-932 keeps the owner test in `create.ts` / `move.ts` as `mine`/`ours` = login equality, followed by the
   `v.isEmpty && underDefaultOwner(...)` noting. If the owner test moved or changed: apply `ownerMayReuse` wherever the
   owner decision is made; the noting must run after it.
3. GWP-932 provides the strict fake gh (`ghJsonFieldCheckSh`, `ghJsonFieldError` in `apps/runner/test/gh-json-fields.ts`),
   the gh 2.107.0 field fixture containing `viewerPermission` for `repo view`, and the AST test over `apps/runner/src`.
   If the fixture lacks `viewerPermission` (it is present on the branch): verify against pinned gh and use it anyway;
   if gh really lacks it, fall back to option 3.3 C.
4. GWP-932's RepoMover tests live in `apps/runner/test/local-repo.test.ts`. If they moved, extend wherever the RepoMover
   fake gh is.
5. GWP-932 makes no change to `apps/server/src/bootstrap/engine.ts`. If it did, re-apply 4.2 on top of it.
