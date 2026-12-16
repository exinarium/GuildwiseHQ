# GWP-246 (2.0 A10): Keep code on this computer: design

Date: 2026-12-16. Status: design, nothing built. Depends on GWP-232 (A1, design files) and GWP-247 (A9, GitHub sign-in with no keys). Both have landed.

Revision 2026-12-16 (after A1, A3 and A9 landed): the assumptions in section 8 were checked against the landed code. Assumption 1 and 3 hold. Assumption 2 holds only in part: A9 built the device sign-in into the Workstations/Integrations Git hosts card, not a `/start/github` route, and it added a GitHub repository limit and a runner-private gh that the move has to use. Changed sections are marked **(rev)**: 2.1, 2.2, 4.3, 4.4, 4.5, 6.1, 7 and 8.

## 1. Question

A new user with no git host account must still get a running project. Their code lives in a git repository on their own computer, and connecting GitHub later moves it across with its whole history (spec G7c, boards fr-15 and np-02, build card A10). How do we do that while reusing the existing clone, worktree, merge and finalize code, keeping the server free of git credentials, and leaving every old flow as it is?

## 2. Findings

### 2.1 What the design set draws (`docs/design/v2/`) (rev)

Checked against the repository copy (`GW2-02-SCREENS.md` and `GW2-prototype.html`): every phrase below matches. Note the typographic apostrophe in "don’t" and in "Sam’s"; copy the words from the repository files, not from this table.

| Where | Words on screen (exact; `{computer}` is the computer name, "Sam’s PC" on the boards) |
|---|---|
| fr-15 "Connect your code", last option | **I don’t have an account anywhere yet** / *Keep the code on {computer} for now. Connect GitHub later and it moves across with its history.* (marks the "Connect your code" setup step done, local) |
| np-02 "Code lives in", option 3 | **Keep it on {computer} for now** / *No GitHub needed. Move it there later with its history.* Summary line when chosen: **On {computer} for now** |
| np-02 callout (repository "new" picked, GitHub not connected) | *GitHub is not connected yet. Connect it, or keep the code on this computer for now.* ("Connect it" links to `/start/github` in the prototype) |
| np-06 bootstrap step (B5) | **Create the code folder on {computer}** / `~/guildwise/<slug>` |
| np-08 ready page, "What was set up" | Code: **On {computer}** |
| s-01 Settings health line "Code hosting" (warning) | *Code kept on this computer. GitHub not connected.* + button **Connect** |
| s-06 Settings, Code hosting, empty state | **Code is kept on this computer** / *Connect GitHub and your projects move there with their history.* + **Connect GitHub** |

GW2-01-SPEC s4 has no special word for this; "Computer" replaces "workstation" in user-facing text. The card's phrase "keep it on this computer" is a summary; the screens use the computer's name. **Not drawn:** a "moving" (waiting) state and a "move failed" state. Section 6.3 covers them.

### 2.2 How the code finds a repository today

- A project repository is a `project_repos` row: `remote_url`, `remote_url_normalized` (unique per project). Created by `addRepoIn`. It is checked by `assertRemoteUrl`, which refuses local paths unless `AOM_ALLOW_LOCAL_REMOTES` is set (tests and simulation only).
- The runner reports its clones (repo scan, origin URL). The server's `matchRepos` (`runner-gateway/handlers.ts` ~L1654) ties a clone to a project repository by `normalizeRemoteUrl(origin) = remote_url_normalized` and writes `workstation_repos`. **About 210 runner call sites key on `remoteUrlNormalized`**: shift payloads, finalize, hygiene, env.ensure, release and the branch ledger. Its own stores are keyed by the normalized origin too: `ledgerRepoKey` (branch-ledger.ts L33) and `repoKeyOf`/`cloneKey` (pushable-tips.ts).
- "Create new" (`repo_requests` + runner command `repo.create`, `RepoCreator`) already does create, clone and first commit. The result handler `applyRepoCreateResult` -> `completeCreatedRepoIn` -> `addRepoIn` then adds the repository. Failure gives the desk alert "Could not create repository" with Retry (`retryRepoCreateIn`).
- `createLocalOrigin` (server/simulation/repos.ts) shows that a bare repository plus a seeded `main` lets clone, worktrees, merge and push all work offline. The runner's test suites run the whole completion path against local bare origins (`vitest.config.ts` sets `AOM_ALLOW_LOCAL_REMOTES=1`).
- How work lands is decided in one place: `effectiveCompletion` (server/commands/completion.ts). Forge-only work is queued from known places: `repo.open_pr` (release-pr.ts, release/publish.ts), `repo.list_prs` (pr-only.ts), `repo.release_facts`, `repo.commit_status` (CI), `repo.list_merged_prs`, and `pr_review.*`.
- Git host state is reported by the runner into `workstations.git_connections` (state only, never a secret; `commands/forges.ts` L37-44). The terminal connect is `guildwise-runner git connect github` (cli.ts `gitConnect`).
- Runner capabilities are announced in `hello` (runner.ts ~L2684) and stored in `workstation_capabilities`.

**What A9 (GWP-247) landed (rev):**
- The device sign-in is `components/github/GitHubConnect.tsx`, mounted in the GitHub row of `GitConnectionsPanel` (Workstations > a computer > Integrations, Git hosts). There is **no `/start/github` route**. The A3 setup hub (`/start`, landed) links its "Connect your code" step to `/integrations?focus=github` (`HUB_LINKS.code`, `apps/server/src/queries/setup-hub.ts` L56).
- `GitConnection` (shared `forge/index.ts`) now carries `account` and, for a GitHub sign-in with the runner's own gh, `access: GitHubAccessFacts` (`limit`, `createdCount`, `defaultOwner`, `owners`, `commitAs`, `connectedVia: 'private'|'legacy'`). It reaches the server in the same `git.status` report as before (`commands/forges.ts`), so the promotion hook stays where section 4.4 put it.
- **GitHub repository limit** (`apps/runner/src/forge/repo-limit.ts`): with a GitHub access record on the computer, every clone, create and push to GitHub is checked by `repoLimit(op, target)`. The default mode is `created` ("Only repositories Guildwise creates"): only repositories recorded by `noteCreated()` are allowed. A create is allowed only under `defaultOwner` (or, in mode `all`, one of `owners`); `resolveCreateName(name)` fills a bare name with the default owner. `pushFrom` / `pushDeleteFrom` (`git/merge-repo.ts`) and `RepoCloner.clone` check the limit before any network call; the credential helper of the runner's own gh checks it again (`useHttpPath=true`).
- **Runner-private gh** (`forge/private-gh.ts`): with an access record for a host, `privateGhFor(host)` returns `{bin, env, helper}` and the runner must use only that gh for the host (never the system gh). Without a record ("legacy") everything is as before. `RepoCreator.gh()`/`helperFor()` and `RepoCloner` already switch on it.
- A local path is not a GitHub target: `normalizeRemoteUrl('/home/u/…/x.git')` gives `home/u/…/x`, whose first segment (`home`, `users`) is taken as a host that has no access record, so `repoLimit` answers "legacy, ok". That is an accident of the parser, not a rule, and with an **unreadable** access record every target, local paths included, is refused. Section 4.3 makes the exemption explicit.
- The setup hub's `repository` fact (`queries/setup-checklist.ts` L225-245, `splitRemote(remote_url_normalized)`) takes the first active project repository of the organization. For a local repository it would show a path (host `home`, name `u/.aom-runner/local-origins/…`) in the hub's done line. Section 4.4 excludes local repositories from it.

## 3. Options compared

| | A. Bare "local origin" in the runner's data folder, clone as usual (**recommended**) | B. The working clone is the only repository (no origin) | C. A virtual URL (`guildwise-local:<id>`) rewritten with `insteadOf` |
|---|---|---|---|
| Reuse | All of it: clone, worktrees, rebase, merge, push, hygiene and finalize see an ordinary `origin`. Same mechanism as `createLocalOrigin` and the runner test suites. | Every `origin/<branch>` use breaks (rule B tips, local-only checks, finalize push). | Works for git, but the GWP-6 broker refuses `insteadOf` rewrites, and `parseRemoteUrl` refuses unknown schemes. |
| Identity on the server | The bare path, normalized, is `remote_url_normalized`: `matchRepos` and the 210 runner call sites need no change. | Needs a new identity path everywhere. | A new scheme everywhere. |
| Safety | The bare repository lives in the runner's private data folder. Sandboxed agents can neither read nor write it (the same as a remote host), so "merges reach main only through finalize" still holds. | Agents work next to the only copy. | As A. |
| Move later | `git push <new> refs/heads/* refs/tags/*` from the bare repository, then `remote set-url origin` in the clone. Worktrees share the clone's config, so all card worktrees switch at once. | History must be reconstructed from the clone. | As A, plus removing the rewrite. |

**Recommendation: A.**

## 4. Design

### 4.1 Data model (server, one migration `30xx_local_repos.sql`)

```sql
ALTER TABLE project_repos ADD COLUMN IF NOT EXISTS local_workstation_id uuid REFERENCES workstations(id);
-- non-null: the repository is local; its origin is a bare repository on that computer. Null: hosted (unchanged).
ALTER TABLE repo_requests DROP CONSTRAINT IF EXISTS repo_requests_provider_check;
ALTER TABLE repo_requests ADD CONSTRAINT repo_requests_provider_check
  CHECK (provider IN ('github','gitlab','bitbucket-cloud','azure-devops','local'));
CREATE TABLE IF NOT EXISTS repo_moves (
  id uuid PRIMARY KEY, project_repo_id uuid NOT NULL REFERENCES project_repos(id),
  project_id uuid NOT NULL REFERENCES projects(id), workstation_id uuid NOT NULL REFERENCES workstations(id),
  provider text NOT NULL CHECK (provider IN ('github')),      -- GitHub first; others when A9 adds them
  target_name text,                                          -- owner/repo or a bare name; null until known
  visibility text NOT NULL DEFAULT 'private',
  status text NOT NULL CHECK (status IN ('waiting_for_host','waiting_for_team','moving','moved','failed')),
  error text, remote_url text, alert_desk_item_id uuid,
  requested_by uuid REFERENCES users(id), created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS repo_moves_open ON repo_moves (project_repo_id)
  WHERE status IN ('waiting_for_host','waiting_for_team','moving');
```

Check the current constraint name and provider list of `repo_requests` in the latest migration before writing this one.

The server stores the bare repository's path as `remote_url` (the runner reports it; it is no more than the `local_path` that `workstation_repos` already stores). It also stores which workstation holds it. It never stores a credential, a token or a host URL with a user in it. Projections: new events `LocalRepoCreated` (or reuse `RepoCreateCompleted` with `local: true`), `RepoMoveRequested`, `RepoMoveStarted`, `RepoMovedToHost`, `RepoMoveFailed`. Add them to the projection rebuild list.

DTO additions (`packages/shared/src/api/projects.ts`):
- `ProjectRepoDto.local?: { workstationId: uuid, workstationName: string } | null`
- `ProjectRepoDto.move?: { status, error: string|null, targetName: string|null, at } | null`
- `ProjectDto.codeLocal?: boolean` (any active repository local), for the project header and health line.

### 4.2 Contract (shared)

```ts
// packages/shared/src/api/projects.ts
export const LocalCodeSchema = z.object({ kind: z.literal('local'), workstationId: z.uuid() }).strict();
export const CreateProjectRequestSchema = z.object({
  ...existing,
  /** "Keep it on {computer} for now": the code starts in a git repository on that computer. Absent: unchanged. */
  code: LocalCodeSchema.optional(),
});
export const MoveRepoToHostRequestSchema = z.object({
  provider: z.literal('github'),
  /** owner/repo or a bare name; absent: the repo folder name under the computer's default owner, private. */
  name: RepoNameSchema.optional(),
  visibility: RepoVisibilitySchema.default('private'),
}).strict();
```

`.strict()` makes a body with `remoteUrl` (or any URL field) under `code` fail. That is unit test 1: it accepts the local option and refuses a remote URL with it.

Runner protocol (`packages/shared/src/protocol/runner.ts` and `repo/index.ts`):
- New capability `LOCAL_REPO_CAPABILITY = 'local-repo:1'` in the runner's `hello`. The server offers or accepts the local choice only for a workstation that announced it. An old runner never gets a command it would misread.
- New command `repo.create_local` with `{requestId, projectId, projectKey, projectName, name /*folder slug*/, branch, commitAs?, signOff?}`. Result: `{ok, remoteUrl /*bare path*/, localPath /*clone*/, error?}`. This is a new type, not a flag on `repo.create`: zod strips unknown keys, so an old runner would otherwise run `gh repo create`.
- New command `repo.move_to_host` with `{requestId, moveId, projectId, repoId, remoteUrlNormalized /*old*/, provider:'github', name, visibility, workingBranch, branchPrefix}`. `name` may be bare; the runner fills the owner (4.3). Result: `{ok, remoteUrl?, pushed?: {branches: string[], tags: number}, step?: 'create'|'push'|'verify'|'switch', error?}`.
- Add both names to `RunnerCommandNameSchema` and `CommandPayloadSchemas` (A9 added `github.access` the same way).

### 4.3 Runner (rev)

**`apps/runner/src/repo/local.ts` (new), `LocalRepoCreator`.** It is the `createLocalOrigin` mechanism, on the user's computer. Idempotent per `requestId`, with a record file like `RepoCreator`.
1. Bare repository: `<dataDir>/local-origins/<slug>-<6 hex>.git`, made with `git init --bare -b <branch>`. The data folder is private to the runner, and sandboxed agents cannot reach it (the same as a remote host).
2. Clone into the first repository root (the same confinement rules as `RepoCloner.clone`: folder name from the slug, never overwrite a non-empty folder). Write the first commit (README `# <project name>`), identity from `commitAs` (or `NO_COMMIT_IDENTITY_MESSAGE`), sign-off as `repo.initial_commit` does, then `git push origin <branch>`. Use `GIT_ALLOW_PROTOCOL=file` in the env of this create, so it cannot reach a network. No gh call of any kind (neither the private nor the system one).
3. Call `afterClone()` (rescan), so `matchRepos` binds the clone at once. Return `{remoteUrl: bare, localPath}`.

Wire it in the command dispatcher next to `repo.create`.

**Local-origin guard (`apps/runner/src/git/local-origin.ts`, new):** `isRunnerLocalOrigin(url)` is true only for a path inside `<dataDir>/local-origins/` (resolved with `realpath`, so `..` and symlinks cannot reach in). Use it in these places:
- `allowLocalRemotes()` call sites (vaults/sync.ts L60, supervisor.ts L4657/L4686) keep refusing every other local path. They also refuse the runner's local origins with a plain reason: *"this project's code is kept on this computer; connect a git host first"*. The DevOps `aom git` broker never pushes on behalf of an agent to a local origin.
- `forgeForUrl` and `PrCreator` return "no forge" for it. If a `pr` ever reaches finalize, it fails with that reason instead of trying `gh`.
- **GitHub repository limit (rev):** `repoLimit()` (`forge/repo-limit.ts`) answers `{ok: true, legacy: true}` for a runner local origin before it reads the access record. Today a local path only passes because its first path segment is read as an unknown host; with an unreadable access record it would be refused, and every finalize push of a local project would fail. The check is in `repoLimit` (the bound function), so `pushFrom`, `pushDeleteFrom` and `RepoCloner.clone` all get it. Do not change `checkGitHubRepo` (the DevOps guard hook uses it in another process, and agents never reach a local origin anyway).
- The repo scan reports it like any origin (no change).

Nothing else changes for cards. Worktrees, card branches, rebase, merge, hygiene and finalize push to `origin` by name.

**`apps/runner/src/repo/move.ts` (new), `RepoMover`.** Idempotent per `moveId`. Runs under `withRepoLock(clone)`.
1. Find the clone by the old `remoteUrlNormalized`. Read its origin from the clone's own config and require `isRunnerLocalOrigin(origin)`, else refuse.
2. **GitHub connected?** Read the bound access record: when GitHub has a record, it must say `connected` (`privateGhFor('github.com')` non-null and the record's host entry connected), else refuse with `notConnectedMessage(computer)` from `repo-limit.ts`. Without a record (legacy, terminal `git connect github`) check `gh auth status` with the system gh, as before. Never read or send a token.
3. **Host repository**: factor out of `RepoCreator.create` (GitHub path) a helper `ensureEmptyHostRepo({name, visibility})` in `repo/create.ts`. It holds, in today's order:
   - `resolveCreateName(name)` (a bare name takes the default owner; "Pick where new repositories are created…" when there is none),
   - `repoNameError`, then `repoLimit('create', {host:'github.com', fullName})`,
   - today's "exists? must be empty and the user's own" check, `gh repo create`, `gh repo view --json url,sshUrl,id,nameWithOwner,databaseId`,
   - `noteCreated('github.com', {fullName, id})`, so the push and every later clone/fetch/push pass the limit in mode `created`,
   - the protocol choice (`git_protocol`) and the auth args, with `this.gh()` (private gh when the host has a record) and `helperFor(host)` plus `credential.https://<host>.useHttpPath=true` when private.

   It returns `{url, sshUrl, fullName, useSsh, authArgs, authEnv}`. `RepoCreator.create` keeps calling it, so its behaviour is unchanged (`repo-create.test.ts` and the A9 tests `repo-limit-enforce.test.ts`, `integrations-service.test.ts` pass unchanged). A repository that exists and is not empty is refused with the host's words ("already exists and is not an empty repository of <login>"). A repository that exists, is empty and is the user's own is reused **and noted as created** (as A9's "Create new" does today; check that path when extracting).
4. **Push everything, never forced**: call `repoLimit('push', url)` first (refuse with its message, `step:'push'`). Then, from the bare repository, `git <authArgs> push --no-verify <url> 'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'` with the hardened git args/env (`hardenedGitArgs`, `GIT_HARDEN_ENV`). Then, from the clone, push each local branch under `branchPrefix` (open card branches that never reached the bare repository) to the same name, again without force. `authArgs` are the `-c credential.https://<host>.helper=… -c …useHttpPath=true` pair from step 3 (or the SSH auth for `useSsh`), so the push uses the runner's own gh and passes its helper's limit check.
5. **Verify**: `git ls-remote <url>` must equal the bare repository's `for-each-ref refs/heads refs/tags` plus the clone branches pushed in step 4 (same names, same shas). Any difference means `step:'verify'`, and nothing is switched.
6. **Switch**: in the clone, `git remote set-url origin <url>`. Write the credential helper (`helperFor(host)`, plus `useHttpPath=true` when `privateGhFor(host)`) or `core.sshCommand` exactly as `RepoCloner.clone` does after a clone (factor out `configureCloneAuth(target, url)` from it; `RepoCloner` keeps calling it), then `git fetch origin`. If any of this fails, set the origin back to the bare path and unset what was written (`step:'switch'`). Worktrees share the clone's config, so every card worktree follows.
7. **Re-key the runner's own records** from the old normalized origin to the new one: the branch ledger (`BranchLedger`), the pushable tips (`TipStore`), and any other runner store keyed by `normalizeRemoteUrl(origin)`. The builder greps `ledgerRepoKey|repoKeyOf|cloneKey|remoteUrlNormalized` in `apps/runner/src/git` and `card-branches`/`branch-moves`. Then `afterClone()` rescan.
8. The bare repository stays on disk as a backup and is not deleted (noted in the card thread). Errors are redacted (`redactGitError`). `error` carries the host's own words (stderr first line) or the limit message, at most 500 characters.

### 4.4 Server (rev)

- `createProject` (commands/projects.ts ~L62): when `code` is present, check that
  1. the workflow uses repositories,
  2. `workstationId` is an active workstation of the caller (`user_id = caller`) with `local-repo:1`,
  3. no other cause refuses it.

  Then, in the same transaction, insert a `repo_requests` row with `provider='local'`, `status='approved'` and `workstation_id`, append `RepoCreateRequested`/`Approved` (reuse; `requestedBy` = the user, so no desk approval is needed, because the user's own choice is the approval), add the creator as project member (already), and `enqueueRunnerCommand(tx, ws, 'repo.create_local', …)`, then `deliver`. Expose it as `addLocalRepoIn(ctx, tx, project, workstationId, user)` so B5's bootstrap step "Create the code folder on {computer}" calls the same function.
- `applyRepoCreateResult` gets a `local` branch, or use a new `applyLocalRepoCreateResult`. On success it calls `completeCreatedRepoIn` with `remoteUrl = bare path`. `addRepoIn` gets an internal option `{ localWorkstationId }` that skips `assertRemoteUrl`'s local refusal **only** for this path and stores `local_workstation_id`. The public `AddRepoRequest` API keeps refusing local paths. On failure, the existing "Could not create repository" alert with Retry is used. `retryRepoCreateIn` sends `repo.create_local` to `req.workstation_id` (not "any connected workstation of the user").
- Local repository rules:
  - `repoSetupEvents` and `existingRepoCloneEvents` queue `repo.clone` only to `local_workstation_id`. Other computers never try to clone a path that does not exist on them.
  - `effectiveCompletion` returns `merge` for a card whose project has a local repository, whatever the card or project default says. `PUT` of `defaultCompletion: 'pr'` and per-card `pr` on such a project are refused with 409 `local_repo` ("Pull requests are not available until you connect a git host").
  - Refuse (409 `local_repo`) and never queue: `repo.open_pr` (release-pr.ts, release/publish.ts), PR-only mode (`pr-only.ts`), `repo.list_prs`, `repo.list_merged_prs`, `repo.commit_status` / CI forge reads, the forge part of `repo.release_facts`, `pr_review.*`, reviewer tokens, and `repo.access` method changes. The builder greps `enqueueRunnerCommand(.*'repo\.` and the `forge_kind` users.
  - **Setup hub (rev):** the hub's `repository` fact (`queries/setup-checklist.ts` ~L225) adds `AND r.local_workstation_id IS NULL`, so a path never shows on `/start`. `codeStep` (`queries/setup-hub.ts`) marks the code step `done` when the organization has a local repository and no host is connected, with `values: { computerName }` only. The existing `doneLine` then says "Your code, on {computer}." (no new words). A connected host or a hosted repository still wins, as today.
- **Move**: `POST /api/projects/:id/repos/:repoId/move-to-host` (project owner, or org Owner/Admin) with body `MoveRepoToHostRequest`.
  - Not local: 409. An open move exists: return it (idempotent).
  - Insert `repo_moves` with status `waiting_for_host` when the holding workstation's `git_connections` has no connected `github`. Otherwise `waiting_for_team`.
  - When GitHub becomes connected on that workstation (`commands/forges.ts`, the `git.status` apply, L37-44: compare the old and new `git_connections`), promote the waiting moves to `waiting_for_team`. If `target_name` is null, fill it with the repository folder name only (bare). **(rev)** The runner fills the owner with the computer's default owner (`resolveCreateName`), which is the one place that knows the limit. For display, the server may show `<access.defaultOwner ?? account>/<name>`, but it never sends a guessed owner.
  - The dispatcher tick (or the move command itself) sees `waiting_for_team`. While a move is open, **no new shift of the project is claimed** (one `NOT EXISTS (open repo_moves)` guard in the claim query, the same way a preparing environment holds cards). When the project has no claimed shift, the server queues `repo.move_to_host` and sets `moving`. So cards that are running finish their step, waiting cards pause, and nobody re-creates anything.
  - Result `ok`, in one transaction: `UPDATE project_repos SET remote_url, remote_url_normalized, local_workstation_id=NULL, forge_kind=NULL` (detected github) through the `RepoMovedToHost` projection, update `workstation_repos` (the same row stays bound; `matchRepos` confirms on the next report), status `moved`, a thread note, `environmentRequestEvents(...,'manual')`, then `dispatcher.trigger()`. Open card branches are found by name, so finalize after the switch merges into and pushes to GitHub.
  - Result not ok: status `failed` with `error` (the host's reason or the limit message), plus a desk alert in the `repoCreateFailed` pattern with Retry/Dismiss (subkind `repo_move_failed`; Retry sets `waiting_for_team` again). The hold lifts, and the project keeps running on the local repository.
- Assistant pack (`apps/server/src/assistant/pack`): one short note in the git-host topic. It says a local project has no pull requests, merges after review and test, and moves with "Connect GitHub".
- The server never calls a model here. It stores no secret.

### 4.5 Web (rev)

- **New project, old dialog** (`pages/Projects.tsx` `NewProjectDialog`; this is today's new-project flow; B4 has not landed): for a code workflow, when `useWorkstations()` shows no connected git host on any of the user's workstations, show a "Code lives in" radio. It has two options: **Keep it on {computer} for now** / *No GitHub needed. Move it there later with its history.*, or "Add repositories in project settings" (today's behaviour, unchanged). Add the np-02 callout above it: *GitHub is not connected yet. Connect it, or keep the code on this computer for now.* **(rev)** "Connect it" goes to `integrationsLink(<the picked computer>, 'github', { connect: true })` (the GitHub row of that computer's Git hosts, where A9's `GitHubConnect` lives); there is no `/start/github` route. With one eligible computer it is pre-picked by name. With more than one, a select of computers with `local-repo:1`. With a git host connected, the dialog is exactly as today (test). Submit sends `code: {kind:'local', workstationId}`.
- **np-02 (B4, GWP-240) and np-06/np-08 (B5, GWP-239)**: whichever of these lands later adds the third "Code lives in" option, the "Create the code folder on {computer}" step and "Code: On {computer}", using `addLocalRepoIn` / `code` and the words below. If B4 has landed when A10 is built, A10 adds the option to B4's section itself.
- **fr-15 (rev)**: there is no `/start/github` screen, so the option **I don’t have an account anywhere yet** / *Keep the code on {computer} for now. Connect GitHub later and it moves across with its history.* is not built as a tile in this card; it moves to whichever card builds the fr-15 screen. The A3 hub still shows the code step as done for a local project (4.4, setup hub), so the hub does not nag. The option's words go into the words file now (marked `drawn`, for that card).
- **Project repository row** (ProjectSettings repositories, `RepoSetupStatus`): for a local repository show **On {computer} for now** instead of the path. Hide the URL, access method, PR-only, release PR and "How finished work lands: pull request" controls. Where they are drawn as needing a host, show the s-06 empty-state words and the **Connect GitHub** button. The button calls move-to-host. **(rev)** When the move is `waiting_for_host`, it routes to `integrationsLink(<holding computer>, 'github', { connect: true })`, so the user signs in on the computer that holds the code (A9's device flow; a sign-in on another computer does not move anything).
- **Settings health and Code hosting** (D4 has not landed; until then the Workstations "Git hosts" card): health line *Code kept on this computer. GitHub not connected.* + **Connect**. Code hosting empty state: **Code is kept on this computer** / *Connect GitHub and your projects move there with their history.* / **Connect GitHub**.
- Every user-facing string goes in one words file, `apps/web/src/words/local-code.ts` (or B4's `pages/new-project/words.ts` if it has landed). Drawn words are marked `drawn`, the undrawn ones (6.3) `pending owner`.

### 4.6 Docs

- Help: new section `## Keep the code on this computer {#local-code}` in `apps/web/src/help/articles/workstations-and-installer.md`, right after "Git hosts". It covers what it is, its limits (one computer holds the code; no pull requests, so work lands after review and test; agents on other computers cannot work on it; uninstalling the runner keeps your code folder), how to connect GitHub later (sign in on the computer that holds the code; the new repository is created under the default owner and counts as one Guildwise created, so "Only repositories Guildwise creates" allows it; what moves: every branch and tag; what happens to running cards; what to do if it fails).
- What's new: `apps/web/src/whats-new/entries/<build date>-keep-code-on-this-computer.md`.
- USER-GUIDE: one paragraph in the repositories section, next to A9's GitHub paragraph.
- Rebuild the assistant pack from the updated help, as A9 did.

## 5. Acceptance criteria mapped

| AC | Where |
|---|---|
| 1 Offered with no host connected; creates a local repository with no terminal | 4.5 dialog, 4.2 `code`, 4.4 `createProject` -> `repo.create_local`, 4.3 `LocalRepoCreator` |
| 2 A card runs end to end; no step reaches a host | 4.3 bare origin (all git unchanged), `GIT_ALLOW_PROTOCOL=file` on create, `isRunnerLocalOrigin` refusals and limit exemption; 4.4 `effectiveCompletion` = merge, forge commands never queued |
| 3 PR and push actions not offered; drawn "connect" state | 4.4 409 `local_repo` refusals; 4.5 hidden controls plus the s-06 words |
| 4 The server stores only "local" and the computer | 4.1 `local_workstation_id` and path; no credential; no model call |
| 5 Connect GitHub pushes everything and switches; the next card uses the remote | 4.3 `RepoMover` steps 2-7 (created under the default owner and noted, so the limit allows it); 4.4 move endpoint, hold, result |
| 6 An open card survives the switch | hold until no claimed shift; branches pushed by name; clone config switch covers worktrees; runner records re-keyed |
| 7 A failure keeps the project local, shows the reason, Retry | 4.3 verify before switch, revert on switch failure; 4.4 `failed` + alert Retry |
| 8 Drawn states and words | 2.1 table, 4.5 |
| 9 Old flows unchanged | `code` optional; dialog unchanged when a host is connected; `repo.create`/`AddRepoRequest`/SSH/installer/A9 device sign-in untouched (`ensureEmptyHostRepo` and `configureCloneAuth` are pure extractions with `repo-create.test.ts`, `repo-limit-enforce.test.ts` unchanged) |
| 10 Help and What's new | 4.6 |

## 6. Risks, edge cases, decisions

### 6.1 Risks (rev)
- **Runner records keyed by origin.** Missing one store in the re-key (4.3 step 7) makes an open card's finalize refuse after the switch ("branch not ours"). Test 6 below covers it.
- **The GitHub limit.** If the move pushes without `noteCreated` (or to a repository the limit does not allow), the push is refused by `pushFrom`/the helper after the switch, and every later card fails. The move therefore creates through `ensureEmptyHostRepo` (which notes it) and checks `repoLimit('push', url)` before pushing; test 4 runs with an access record in mode `created`.
- **The move hold** must not leave a project stuck. A `moving` move older than 30 minutes with no result goes to `failed` ("The computer did not answer"), the same pattern as `PREPARE_STALE_MS`.
- **Multiple computers.** A local repository is bound to one computer; cards are only claimable where `workstation_repos` has the clone, which is that one. Agents hired on another computer simply do not get its cards (stated in the help). GitHub must be connected on the holding computer for the move.
- **Sizing.** About 600-900 changed lines across shared, server, runner and web, plus a migration. The card says "small"; this is **large** (risk recorded).

### 6.2 Rare cases (card thread, no backlog items)
- The computer holding the code is offline: the move waits (`waiting_for_team` is not reached because the command cannot be delivered; the move stays queued durably).
- The GitHub repository already exists with commits: refused with the host's reason; the user picks another name (Retry with a name field in the alert) or empties it.
- No default owner set on the computer (rare: the sign-in fills it): refused with A9's "Pick where new repositories are created…" message; Retry after setting it.
- A local branch diverged from the bare repository: the non-forced push of that branch fails, so the move fails and nothing is switched.
- Uninstalling the runner removes the bare repository; the clone in the repository folder still holds every commit.

### 6.3 Undrawn words (as decided for B4, ledger fcf7c081: drawn patterns only, kept in one words file, pending owner confirmation)
- Moving (waiting): on the repository row and Code hosting: **Moving to GitHub…** / *The team pauses until every branch is on GitHub.* (spinner, as fr-16's "Waiting for GitHub…").
- Waiting for sign-in: **Connect GitHub to move the code** (the drawn Connect GitHub button stays).
- Failed: desk alert title **Could not move {project} to GitHub**, body *{host's reason}* + *Your code is still on {computer}; nothing was lost.* Options **Try again** / **Dismiss** (the repoCreateFailed pattern).

## 7. Test plan for the builder (unit, vitest) (rev)

1. shared: `CreateProjectRequestSchema` accepts `code:{kind:'local',workstationId}` and refuses `code` with a `remoteUrl` key or a bad uuid; `MoveRepoToHostRequestSchema` refuses extra keys; both new runner commands parse in `protocol.test.ts`.
2. server: `createProject` with `code` inserts an approved `repo_requests(provider='local')`, queues `repo.create_local` to that computer only, stores no credential. Refused for another user's computer or one without `local-repo:1`. The result handler adds `project_repos` with `local_workstation_id`. `effectiveCompletion` gives `merge`. `repo.open_pr`/PR-only/`pr` default give 409. `repoSetupEvents` skips other computers. The setup hub shows the code step done "on {computer}" and never a path.
3. runner: `LocalRepoCreator` makes the bare repository and clone, first commit pushed, with `GIT_ALLOW_PROTOCOL=file` and no `gh` call (spy). Then `ensureWorktree` plus a merge through `completion` into the local working branch works. `repoLimit('push', <local origin>)` is ok even with an unreadable access record.
4. runner: `RepoMover` against a second local bare repository standing in for GitHub (fake `gh` as in `repo-create.test.ts` / `repo-limit-enforce.test.ts`, with a bound memory access store in mode `created` and a default owner). Every branch (including an unpushed `guildwise/*` card branch) and tag is on the target, shas equal, origin switched, the new repository noted as created, the clone's helper is the private one with `useHttpPath`, ledger and tips re-keyed. A push failure (target with a commit, or a pre-receive hook that rejects) leaves origin on the bare repository and returns the host's stderr. A verify mismatch does not switch. Not connected gives A9's not-connected message and touches nothing.
5. server: move endpoint state machine (`waiting_for_host` -> `waiting_for_team` on git.status -> `moving` only with no claimed shift -> `moved` updates `project_repos`; `failed` raises the alert, Retry re-queues). The claim guard holds cards while a move is open.
6. runner: after a move, finalize of a card branch created before the move merges and pushes to the new origin (through `pushFrom`, which passes the limit).

E2E (tester, new spec `e2e/tests/local-code.spec.ts`): as in the card's test plan, with the e2e runner's fake `gh` (as `e2e/tests/github-signin.spec.ts` sets up) and a local bare repository as "GitHub", and `AOM_ALLOW_LOCAL_REMOTES` only for the fake host. Regression specs: agent-projects, installer, project-convert, pairing, hr (hiring one agent), github-signin.

## 8. Assumptions about dependencies (checked after they landed) (rev)

1. **A1 (GWP-232)**: holds. `docs/design/v2/` has the design set; every phrase in 2.1 matches `GW2-02-SCREENS.md` and `GW2-prototype.html` (typographic apostrophes).
2. **A9 (GWP-247)**: holds in part. The device sign-in and a `git.status` report with `github` connected plus `account` (and `access` facts) are there. **`/start/github` is not**: the sign-in lives in `GitHubConnect` on the computer's Git hosts card, and the A3 hub links to `/integrations?focus=github`. As planned for this case, the fr-15 option moves to whichever card builds that screen and "Connect GitHub" opens the holding computer's Git hosts (GitHub row). The promotion hook stays in `commands/forges.ts`. New since the design: the GitHub repository limit and the runner-private gh; the move and the local-origin guard follow them (4.3, 6.1).
3. **B4 (GWP-240) and B5 (GWP-239)**: hold. Neither has landed (no `pages/new-project`; `CreateProjectRequest` unchanged). A10 builds into today's NewProjectDialog and exposes `code` / `addLocalRepoIn` for them.
4. **D4** (Settings, Code hosting) has not landed. The s-01/s-06 words show on the project repository row and the Workstations Git hosts card until those screens exist.
