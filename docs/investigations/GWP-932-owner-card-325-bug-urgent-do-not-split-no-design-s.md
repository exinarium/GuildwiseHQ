# GWP-932: a new GitHub repository is created but the project start fails

Base branch: `release/guildwise2.0`. Bug fix, one card. Owner card 325.

## 1. The question

When a project starts with a new private GitHub repository, the repository step stops with "coffee-corner was not
created. Nothing was changed.", but the repository was created on GitHub. "Try again" fails as well. What is wrong,
and what change makes the first attempt work, lets a retry recover the empty repository left by the old fault, and
shows the user what really happened, without weakening the repository limit?

## 2. Findings

### 2.1 The fault chain (confirmed in the code)

`apps/runner/src/repo/create.ts`, `RepoCreator.create()` (GitHub path):

1. `gh repo view <name> --json url,sshUrl,isEmpty,owner` (line 178): not found, so it goes on to create.
2. `gh repo create <name> --private` (line 204): works. **The repository now exists on GitHub.**
3. `gh repo view <name> --json url,sshUrl,id,nameWithOwner,databaseId` (line 211-217): gh has no `databaseId`
   field for `repo view`, so it fails with `Unknown JSON field: "databaseId"` and exit 1 (checked offline with
   gh 2.46.0, see 2.4; the owner saw the same with 2.107.0). The result carries **no code** (line 219-222).
4. `noteCreated()` (line 231) never runs, so under the limit "Only repositories Guildwise creates" the repository is
   not on the host's `created` list.
5. `apps/runner/src/bootstrap/index.ts:32-33` `asCode()` maps a missing code to `create_refused`, and
   `packages/shared/src/bootstrap/words.ts:200-204` shows "<repo> was not created. Nothing was changed." Both parts
   are wrong.

Retry (same request, `requestId = jobId`):

6. The view at line 178 finds the empty repository, `mine && v.isEmpty` is true, and it is reused (`existing = true`).
7. The clone (line 261) runs git with `ghAuthArgs()` and the private gh's helper `guildwise-runner git-credential`
   (`forge/private-gh.ts:102-104`). That helper calls `checkGitHubRepo(..., 'fetch', ...)`
   (`forge/git-credential.ts:32`). The repository is not in `created` and the mode is `created`, so it is refused and
   the clone fails, again with no code, so again `create_refused`.

`apps/runner/src/repo/move.ts`, `RepoMover.moveLocked()` has the same fault: `databaseId` at line 208, `noteCreated`
only at line 225 after that view. On a retry the empty repository is reused (line 170-187) but never noted, so
`repoLimit('push', remoteUrl)` (line 237) and the credential helper refuse the push.

`databaseId` came in with 595c72a43 ("Check the GitHub repository limit on clone, create and push and use the runner's
own gh"). Since that commit no real GitHub creation has worked. The unit fakes (`apps/runner/test/repo-create.test.ts`
`fakeGh`, `local-repo.test.ts` `fakeGh`) and the E2E fake (`e2e/tests/github-signin.spec.ts:101`, which even prints a
`databaseId`) answer any `--json` field, so no test caught it.

### 2.2 Where `noteCreated` and the limit live

- `forge/repo-limit.ts:210` `noteCreated(host, repo)` calls `recordCreated()` (`forge/github-access.ts:197`). That
  call is a no-op in legacy mode (no record, or the host is not in the record). It **replaces** an existing entry with
  the same full name (case-insensitive) or the same id. So noting first without an id and again later with the id is
  safe and leaves one entry.
- `recordCreated` → `updateHost` can throw when the record file cannot be written.
- `checkGitHubRepo(..., 'create', ...)` already refuses a create whose owner is not the default owner (modes
  `created` and `chosen`). In mode `all` the other owners the sign-in can see are allowed too.
- The clone and push credential check (`git-credential.ts`) reads the record file on every call, so a `noteCreated`
  written before the clone is seen by the helper process.

### 2.3 Error codes today

- `RepoCreateResult.code` is a free `string` (max 40) in `packages/shared/src/repo/index.ts:144`.
- `BOOTSTRAP_ERROR_CODES` (`packages/shared/src/bootstrap/errors.ts`) is a zod enum. The server parses the step result
  with it, so an unknown code from a newer runner to an older server becomes `internal` (engine.ts:397-404). That is
  safe.
- `FAIL_CODES` + `asCode()` in `apps/runner/src/bootstrap/index.ts` turn every unlisted or missing code into
  `create_refused`. This is the "errors without a code" fault of R4.
- The bootstrap executor already logs the runner's real reason (`bootstrap repository: ${made.error}`, line 146).
  The server keeps only code and facts (the "never stores a free-text error" test in `apps/server/test/bootstrap.test.ts`).
- The `repo.create` desk command (`apps/server/src/commands/repo-create.ts:626`) shows the runner's `error` text in
  a desk alert ("Could not create repository X", body = error + "Nothing was added to project"). It needs no change.
  The runner's new error text already says the repository was created.
- `RepoMoveToHostResult` has `step` and `error` only. The server shows `error` as the move's failure
  (`apps/server/src/commands/local-repo.ts` `applyRepoMoveResult`).

### 2.4 `gh ... --json` calls in `apps/runner/src` and their fields

I could not reach github.com or the pinned binary from this shift, so I checked the lists with the system gh 2.46.0.
`GH_TOKEN=dummy GH_CONFIG_DIR=<empty> gh <cmd> --json zzz` prints "Unknown JSON field" and the full "Available
fields:" list **offline, before any API call**. gh only adds fields over time, so a field valid in 2.46.0 is valid
in 2.107.0. The two fields marked "check" are missing from 2.46.0 and must be checked against 2.107.0 itself.

| # | File:line | Command | Fields | 2.46.0 |
|---|-----------|---------|--------|--------|
| 1 | forge/github.ts:217 | repo list | `FIELDS` = nameWithOwner,url,sshUrl,isPrivate,defaultBranchRef | ok |
| 2 | forge/github.ts:232 | repo view | `FIELDS` | ok |
| 3 | forge/github.ts:244 | repo view | defaultBranchRef | ok |
| 4 | forge/github.ts:264 | pr list | number,url,title,author,headRefName,baseRefName,createdAt,additions,deletions,changedFiles,isCrossRepository,headRefOid | ok |
| 5 | forge/github.ts:308 | pr list | number,url,title,author,headRefName,baseRefName,headRefOid,mergeCommit,mergedAt,additions,deletions | ok |
| 6 | forge/github.ts:352 | pr list | number,url | ok |
| 7 | forge/github.ts:403 | pr view | state | ok |
| 8 | forge/github.ts:415 | pr view | headRefOid,**baseRefOid** | **check** (not in 2.46.0) |
| 9 | forge/github.ts:432 | pr view | body,**closingIssuesReferences** | **check** (not in 2.46.0) |
| 10 | forge/github.ts:450 | issue view | title,body | ok |
| 11 | forge/github.ts:522 | release view | url,isDraft | ok |
| 12 | forge/github.ts:576 | pr view | mergeCommit | ok |
| 13 | forge/github.ts:591 | repo view | visibility | ok |
| 14 | external/github.ts:112-119 | issue view | title,body,state,url,labels,comments | ok |
| 15 | external/github.ts:175 | issue view | comments,url | ok |
| 16 | integrations/poll.ts:66-77 | issue list | number,title,body,url,labels | ok |
| 17 | repo/create.ts:178 | repo view | url,sshUrl,isEmpty,owner | ok |
| 18 | repo/create.ts:211-217 | repo view | url,sshUrl,id,nameWithOwner,**databaseId** | **invalid** |
| 19 | repo/move.ts:167 | repo view | url,sshUrl,isEmpty,owner | ok |
| 20 | repo/move.ts:203-209 | repo view | url,sshUrl,nameWithOwner,**databaseId** | **invalid** |

Other `'--json'` literals in `apps/runner/src` do not belong to gh: codex, `claude auth status`, `aom` in the mock
adapters, and the option lists in `devops/guard.ts` and `adapters/mock-desk-chat.ts`. The field-check test must
classify them explicitly (see 3.6).

2.46.0 lists (for reference; the fixture must come from 2.107.0):
- repo view / repo list: assignableUsers … id, isEmpty, isPrivate, name, nameWithOwner, owner, sshUrl, url, visibility,
  … (no `databaseId`).
- pr view / pr list: additions, assignees, author, autoMergeRequest, baseRefName, body, changedFiles, closed, closedAt,
  comments, commits, createdAt, deletions, files, headRefName, headRefOid, headRepository, headRepositoryOwner, id,
  isCrossRepository, isDraft, labels, latestReviews, maintainerCanModify, mergeCommit, mergeStateStatus, mergeable,
  mergedAt, mergedBy, milestone, number, potentialMergeCommit, projectCards, projectItems, reactionGroups,
  reviewDecision, reviewRequests, reviews, state, statusCheckRollup, title, updatedAt, url.
- issue view / issue list: assignees, author, body, closed, closedAt, comments, createdAt, id, labels, milestone,
  number, projectCards, projectItems, reactionGroups, state, title, updatedAt, url.
- release view: apiUrl, assets, author, body, createdAt, id, isDraft, isPrerelease, name, publishedAt, tagName,
  tarballUrl, targetCommitish, uploadUrl, url, zipballUrl.

## 3. Design

### 3.1 Numeric id without `databaseId` (R1)

New small module `apps/runner/src/repo/gh-repo-id.ts`, used by both create.ts and move.ts (both have their own private
`gh()`):

```ts
/** The numeric id of a GitHub repository (`gh api repos/OWNER/NAME --jq .id`); undefined when gh fails or prints no number. */
export async function ghRepoId(
  gh: (args: string[]) => Promise<{ exitCode?: number; stdout?: unknown }>,
  fullName: string,
): Promise<number | undefined> {
  try {
    const r = await gh(['api', `repos/${fullName}`, '--jq', '.id']);
    const out = String(r.stdout ?? '').trim();
    return r.exitCode === 0 && /^\d{1,15}$/.test(out) ? Number(out) : undefined;
  } catch {
    return undefined; // optional: never a reason to fail the start
  }
}
```

`fullName` has already passed `repoNameError()`, so it is safe in the path. The id is optional everywhere.

### 3.2 create.ts, new order (R1-R4)

```text
view = gh repo view NAME --json url,sshUrl,isEmpty,owner          (unchanged)
if view ok:
   refuse unless mine && (isEmpty || isOurClone)  → repo_exists_other  (unchanged, AC3)
   url/sshUrl; existing = true
   if isEmpty && underDefaultOwner(NAME):                              (R3, new)
       note(NAME)          // adopted as created by Guildwise, BEFORE the clone
   onGitHub = true
else if not "not found": error, code 'internal'                      (was: no code → create_refused)
else:
   gh repo create …  fails → code 'create_refused'                   (unchanged; truthful)
   note(NAME)                                                         (R2: first thing after create succeeded)
   onGitHub = true
   again = gh repo view NAME --json url,sshUrl,nameWithOwner          (databaseId and id removed)
   again fails → created_not_copied
   url/sshUrl; if nameWithOwner differs only in case, nothing more is needed (sameRepo is case-insensitive)
if (noted) { id = await ghRepoId(gh, nameWithOwner ?? NAME); if (id) note(fullName, id) }   (replaces the entry)
… clone / first commit / push as today …
```

Details:

- `note()` = `noteCreated('github.com', {...})` in a try/catch. A write failure returns
  `{ ok: false, code: 'created_not_copied', error: '<name> was created on GitHub but Guildwise could not record it: <reason>' }`
  for a created repository. For an adopted one it returns the same code, because the repository exists on GitHub either
  way. Without the note the clone would be refused anyway, so stopping here with the real reason is honest.
- **Adoption rule (R3, the limit is not widened).** All of these must hold, and together they are exactly what a
  successful create of this request would have produced:
  1. `repoLimit('create', NAME)` passed (line 149; the owner is the default owner in modes `created`/`chosen`);
  2. the repository is owned by the signed-in gh account (`mine`, unchanged);
  3. `v.isEmpty === true` (a repository with content is never noted, not even in the `isOurClone` branch);
  4. new: the owner part of NAME equals the host's `defaultOwner` in the bound record (this also covers mode `all`,
     where the create check allows other owners). Add to `forge/repo-limit.ts`:
     ```ts
     /** True when `owner/name` is under the host's default owner in the bound record (false in legacy mode or when unreadable). */
     export function underDefaultOwner(fullName: string, host = 'github.com', read: AccessRead = boundAccess()): boolean
     ```
  5. it is found by this `repo.create` run for this request's name. The runner cannot prove that the old faulty run of
     the same request made it (no record was written), so "for this same request" means: only inside `RepoCreator.create`
     for the requested name. Adoption happens nowhere else (not in clone, not in the forge list). From now on R2 notes
     every creation at once, so later leftovers are on the list already.
  In legacy mode (no record) `noteCreated` is a no-op and behaviour is exactly as today.
- **Truthful errors (R4).** Once `onGitHub` is true (created now or adopted), every later failure returns code
  `created_not_copied`. That covers the view after create, the "already exists and is not a clone" target, the clone,
  the symbolic-ref, no commit identity, the commit and the push. The error text keeps the real reason, for example
  `${p.name} was created on GitHub but could not be copied to this computer: git clone failed: <stderr>`. Move the part
  after creation into a private method (for example `copyAndCommit(...)`) and wrap its call in a try/catch. An
  `AppIdentityError` is re-thrown unchanged, so `run()` keeps its `appIdentityWire` mapping. Any other throw becomes
  `{ ok: false, code: 'created_not_copied', error: message }`. A small helper keeps it in one place:
  `const notCopied = (why: string): RepoCreateResult => ({ ok: false, code: 'created_not_copied', error: \`${p.name} was created on GitHub but could not be copied to this computer: ${why}\` })`.
- Errors before anything exists on GitHub that have no code now get one: `could not check X` gets `internal`. A missing
  repo root, a root that does not exist, a path outside the root and an invalid name get `internal`. Keep
  `not_signed_in`, `no_default_owner`, `outside_limit`, `repo_exists_other` and `create_refused` (gh repo create
  refused) as they are.
- `createViaForge` (GitLab, Azure, Bitbucket) is out of scope except that its post-create failures may use the same
  `notCopied` helper. That is optional: it has no `databaseId` and no limit record.

### 3.3 Bootstrap mapping (R4)

`apps/runner/src/bootstrap/index.ts`:
- add `'created_not_copied'` to `FAIL_CODES`;
- `asCode()` falls back to `'internal'`, not `'create_refused'`.

Other `fail('create_refused')` calls in the same file (starter/commit steps: no clone found, symbolic-ref failed,
commit failed) are explicit codes, not "errors without a code", so leave them. Only the repository step is the reported
fault.

`packages/shared/src/bootstrap/errors.ts`: add `'created_not_copied'` to `BOOTSTRAP_ERROR_CODES` (after
`clone_failed`). There is no DB check constraint on the code (checked: no SQL mentions these codes).

`packages/shared/src/bootstrap/words.ts` `failureText()`:

```ts
case 'created_not_copied':
  return {
    title: `${repo} was created on GitHub but could not be copied to ${computer}.`,
    body: 'Try again.',
  };
```

Also add `'created_not_copied'` to the "every code has a title and a body" list in
`packages/shared/test/bootstrap.test.ts`.

Server (`apps/server/src/bootstrap/engine.ts`) needs no change for this card. Line 460 maps a server-side
`ensureRepoRow` refusal to `create_refused`. That path has an HttpError code and the runner reported success, so it is
not the reported fault. It still says "Nothing was changed" after a real creation, though. **Recommendation:** leave it
and file it as a backlog suggestion rather than widen this card.

### 3.4 move.ts (the same rules)

- Line 203-209: view with `url,sshUrl,nameWithOwner` only.
- Call `noteCreated` directly after `gh repo create` succeeded (before the view), then `rememberTarget`. After the view,
  `ghRepoId` and a second `noteCreated` with the id if there is one. A `noteCreated` throw ends the move with the
  "created on GitHub but …" error (see below).
- Existing repository branch (line 170-187): when `ours && v.isEmpty && underDefaultOwner(fullName)`, call
  `noteCreated('github.com', { fullName })` before the push (and the id lookup as above). The `ourTarget` branch
  (non-empty, left by this same move) is **not** noted, same as today, so a repository with content stays refused
  under `created` unless this runner created or adopted it.
- Truthful result: add `code: z.string().max(40).optional()` to `RepoMoveToHostResultSchema`
  (`packages/shared/src/repo/index.ts:185`). This is not a strict object and the server ignores unknown keys, so it is
  backward compatible. Once the repository is on GitHub (created or adopted), every failure (view after create, push,
  verify, switch) gets `code: 'created_not_copied'`. The view-after-create failure gets the error
  `${fullName} was created on GitHub but the code could not be moved to it: <reason>. Try again.` The existing step
  values stay (`create` for the view after create, `push`/`verify`/`switch` as today). The server shows `error` as it is
  today, so no server change.

### 3.5 Fake gh strictness (R5)

One shared test helper, new file `apps/runner/test/gh-json-fields.ts`:

- `GH_JSON_FIELDS`: loaded from the fixture `apps/runner/test/fixtures/gh-2.107.0-json-fields.json`. Shape:
  `{ "version": "2.107.0", "commands": { "repo view": [...], "repo list": [...], "pr view": [...], "pr list": [...], "issue view": [...], "issue list": [...], "release view": [...] } }`.
  Add a test that `version` equals `GH_CLI_PIN.version` (`packages/shared/src/forge/gh-pin.ts`), so a gh upgrade
  forces a fixture refresh.
- `ghJsonFieldError(args: string[]): { exitCode: 1; stdout: ''; stderr: string } | null`: finds `--json <list>`,
  takes the command from `args[0] + ' ' + args[1]` and checks each comma-separated field. An unknown field gives the
  real gh text: `Unknown JSON field: "<field>"\nAvailable fields:\n  <one per line>` and exit 1. An unknown command with
  `--json` also fails (fail closed), so a new call must be added to the fixture.
- `ghJsonFieldCheckSh(): string`: the same check as a POSIX sh snippet (a `case` over the command, then a loop over
  `IFS=,`) for the shell-script fakes. It is generated from the same fixture so the two cannot drift.

Use it in:
- the shell fakes: `repo-create.test.ts` `fakeGh`, `local-repo.test.ts` `fakeGh`, `repo-create-post-as.test.ts`.
  Insert the snippet first in the script. Each of these fakes also needs an `api repos/*` branch that prints a number,
  and one that fails on demand (a marker file) for the id-fails test;
- the Executor-level fakes that script gh (`FakeExec` classes in `forge-list-prs.test.ts`, `outbound-adapters.test.ts`,
  `tracker-post-as.test.ts` and any other test whose fake answers a `gh … --json` command; grep `'--json'` and
  `--json` regex rules under `apps/runner/test`): call `ghJsonFieldError(args)` first when `cmd` is gh.

How to make the fixture from 2.107.0 (the builder does this; I could not fetch it in this shift):
1. `aom fetch-pinned --url https://github.com/cli/cli/releases/download/v2.107.0/gh_2.107.0_linux_amd64.tar.gz --checksums https://github.com/cli/cli/releases/download/v2.107.0/gh_2.107.0_checksums.txt`.
   The SHA-256 must equal `GH_CLI_PIN.files['linux-x64'].sha256` (3ff57ee1…).
2. Extract it in the scratch folder and run, for each command,
   `GH_TOKEN=dummy GH_CONFIG_DIR=$TMPDIR/ghc <gh> repo view a/b --json zzz` (likewise `repo list`, `pr view 1 -R a/b`,
   `pr list -R a/b`, `issue view 1 -R a/b`, `issue list -R a/b`, `release view v1 -R a/b`). It works offline and
   prints the list after "Available fields:".
3. Write the lists to the fixture and say in the handoff where they came from.
If `fetch-pinned` is refused, ask DevOps with `aom devops` to run step 2 with the runner's own pinned gh
(`<dataDir>/tools/gh/2.107.0/bin/gh`). Do not use the system gh (2.46.0) for the fixture.

### 3.6 The one field-check test (R5, AC "one test enumerates every call")

New `apps/runner/test/gh-json-fields.test.ts`. It uses the TypeScript compiler API, as `apps/runner/test/plain-words.test.ts`
already does:

1. Walk every `.ts` file under `apps/runner/src`.
2. For every `ArrayLiteralExpression` with a string-literal element `'--json'`:
   - read the element after it: a string literal, or an identifier resolved to a `const` string in the same file
     (`FIELDS` in forge/github.ts);
   - read the command from the first two string-literal elements (`'repo','view'`, `'pr','list'`, …);
   - arrays whose first elements are not a gh command in the fixture must be in an explicit `NOT_GH` allow-list by
     file (codex.ts, claude-auth.ts, ai-found.ts, claude-code.ts, mock-agent.ts, mock-desk-chat.ts, devops/guard.ts,
     cli.ts, …) or the test fails. So a new gh call with an unknown shape can never slip through.
3. Check every field against `GH_JSON_FIELDS[command]`. Report all violations at once (`file:line command field`).
4. Also check that the 20 calls of 2.4 are found, with a lower bound on the count (for example `>= 18` after the fix),
   so a broken scanner cannot pass with zero calls.
5. A second `it`: `ghJsonFieldError(['repo','view','a/b','--json','databaseId'])` gives exit 1 and
   `Unknown JSON field: "databaseId"`. Run the generated sh snippet once through `/bin/sh` with the same arguments
   and expect the same.

If 2.107.0 lacks `baseRefOid` (row 8), read the base sha with `gh api repos/${repo}/pulls/${id} --jq .base.sha` in
`changeHeads` instead. If it lacks `closingIssuesReferences` (row 9), take the closing issues with
`gh api graphql -f query=... closingIssuesReferences(first:5){nodes{number repository{name owner{login}}}}` in
`changeIntent`. Only do this if the fixture shows they are missing. Keep each method's return shape and add a unit test
per changed method.

### 3.7 E2E (tester, not the builder)

`e2e/tests/github-signin.spec.ts` is an existing spec, so builders do not edit it. The tester changes its fake gh:
- reject unknown `--json` fields with `Unknown JSON field: "<f>"`, exit 1, using the 2.107.0 lists for the commands it
  answers (`repo view`, `repo list`);
- stop printing `databaseId` in the `repo view` answer;
- answer `gh api repos/<owner>/<name> --jq .id` with a number. Today its `api` branch prints the login for any
  `--jq`, which the runner must treat as "no id" (the builder's `ghRepoId` regex does);
- a scenario: limit `created`, start a project with a new private repository, and the repository and commit steps
  finish.
The other specs with a fake gh (`outbox`, `project-convert`, `intake`, `guide-screenshots`) keep working, because the
runner asks for fewer fields, not more. Making them strict too is optional for the tester.

## 4. Options considered

| Topic | Option | Verdict |
|-------|--------|---------|
| Numeric id | `gh repo view --json id` (GraphQL node id `R_…`, not numeric) | no: not the numeric id `RepoId.id` needs |
| | `gh api repos/O/N --jq .id`, optional | **chosen** (card R1) |
| | drop the id entirely | works (id is optional) but loses the rename-proof match; card asks for the lookup |
| Adoption on retry | adopt any empty own repository | **chosen**, narrowed to the default owner + create-limit check; same reach as a fresh create |
| | a per-request "pending" marker written before `gh repo create` | not needed once R2 notes right after create; cannot help with leftovers of the old fault |
| Field check | regex scan of the sources | fragile with multi-line arrays and the `FIELDS` constant |
| | TS AST scan + fixture + fail-closed on unclassified `--json` arrays | **chosen** |
| | central registry of all field strings in src | bigger refactor, not asked |
| Code for post-create failures | reuse `clone_failed` ("Nothing was changed") | no: not true after creation |
| | new `created_not_copied` | **chosen** (card R4) |

## 5. Files to change

- `apps/runner/src/repo/create.ts`: new order, adoption, `notCopied` codes, `internal` codes, no `databaseId`.
- `apps/runner/src/repo/move.ts`: same.
- `apps/runner/src/repo/gh-repo-id.ts` (new): `ghRepoId`.
- `apps/runner/src/forge/repo-limit.ts`: `underDefaultOwner()`.
- `apps/runner/src/bootstrap/index.ts`: `FAIL_CODES` + `asCode` fallback `internal`.
- `packages/shared/src/bootstrap/errors.ts`, `packages/shared/src/bootstrap/words.ts`: new code and words.
- `packages/shared/src/repo/index.ts`: optional `code` on `RepoMoveToHostResultSchema`.
- Possibly `apps/runner/src/forge/github.ts` (rows 8/9, only if the fixture says so).
- Tests: `apps/runner/test/repo-create.test.ts`, `local-repo.test.ts`, `repo-create-post-as.test.ts`, the FakeExec
  tests named in 3.5, new `gh-json-fields.ts`, `gh-json-fields.test.ts`, fixture JSON,
  `apps/runner/test/bootstrap*.test.ts` (asCode), `packages/shared/test/bootstrap.test.ts`.
- No server change. No web change: the words come from shared `failureText`.

## 6. Tests (unit) and how they map to the acceptance criteria

Bind a memory access store in the runner tests (`memoryAccessStore` + `bindRepoLimit(store, 'Studio')`, no private gh
paths, so the system-gh helper is used and git stays local; `afterEach(() => bindRepoLimit(null))`), host
`github.com` connected, mode `created`, `defaultOwner: 'acme'` (the fake's login must own `acme/...`: use login `acme`
or set `.owner` files). To prove "before the clone", snapshot `store.current` from the fake gh's call order or make the
clone fail on purpose and assert the entry is already there.

| # | Test | AC |
|---|------|----|
| T1 | create, mode `created`: `repo create` then the entry in `created` (with the id from `api repos/…`), clone ok; calls log has no `databaseId` | AC1, AC4, AC5 |
| T2 | `api repos/…` fails (marker): start still ok, entry without id | AC4 |
| T3 | view after create fails (marker): `code: 'created_not_copied'`, error says "was created on GitHub"; entry already in `created`; second run (same requestId) succeeds and reuses the repository | AC5, AC6 |
| T4 | clone fails after create (for example target folder exists and is not a clone): `created_not_copied`, entry present | AC5, AC6 |
| T5 | retry on an empty repository not on the list (old fault): noted before the clone, ok, `existing: true` | AC2 |
| T6 | retry on an empty own repository under a non-default owner (mode `all`): **not** noted | limit not widened |
| T7 | repository with content: `repo_exists_other`, not noted, nothing cloned (extends the existing test) | AC3 |
| T8 | bootstrap `asCode`: missing code gives `internal`; `created_not_copied` passes through; never `create_refused` for no code | AC7 |
| T9 | `failureText('created_not_copied', …)` title "<repo> was created on GitHub but could not be copied to Studio." body "Try again." | AC6 |
| T10-T15 | move.ts: T1-T7 again for `RepoMover` (created list before push, id optional, `created_not_copied` with the real reason in `error`, empty adopted, content refused, no `databaseId`) | AC10 |
| T16 | field-check test over `apps/runner/src` + fixture version == `GH_CLI_PIN.version` | AC9 |
| T17 | fake gh helper and sh snippet reject `databaseId` with `Unknown JSON field` / exit 1 | AC8 |

AC8 for `e2e/tests/github-signin.spec.ts` is the tester's (recorded E2E change). The manual UAT on a Mac with real
gh 2.107.0 (first attempt, then "Try again" on an old empty leftover) is for the owner.

## 7. Risks

- **Fixture source.** The lists must come from 2.107.0 (see 3.5). If rows 8/9 turn out to be invalid, there is more
  work in forge/github.ts (PR review paths). It stays contained to two methods.
- **Over-adoption.** Limited to empty + own account + default owner + the create check passed + only in
  `RepoCreator.create`/`RepoMover`. An empty repository gives no data access, and the same request could have created
  it.
- **Record write failure** right after create: reported as `created_not_copied` with the reason. The retry adopts it
  (empty) and notes it again.
- **Mixed versions.** A new runner with an old server sends `created_not_copied`, which the old server's schema turns
  into `internal` ("Something went wrong. Nothing was lost."). Acceptable.
- **Tests that bind the limit** leak global state: always unbind in `afterEach`.
- The e2e fake's `api --jq` answers the login string. `ghRepoId` must reject non-numeric output (the regex does).

## 8. Out of scope

The "ask the DevOps engineer" button (owner card 326). The server's `ensureRepoRow` → `create_refused` mapping
(engine.ts:460) goes to the backlog as a suggestion. So does the pre-existing refusal of a retry on an empty
repository whose default owner is an organisation (`mine` compares with the user's login). R3 keeps "signed-in
account", so it is unchanged here.
