# The runner creates a missing local working branch from origin

## Question

Some runner paths need the project's working branch, or a card's base branch, in the clone. When a clone only has a local `main` (the production clones of GuildwiseHQ and guildwise-cloud: `origin/development` exists, but there is no local `development`), shifts are turned away and finalize fails. The working-branch sync says outright that it does not create the branch (`reason=no-local-branch`). How should the runner create a missing local branch from origin, safely, in every path that needs one?

## Findings

### What the production clone looks like

The GuildwiseHQ clone on the workstation (read-only check from this worktree):

```
refs/heads/main                  269b3723  upstream refs/remotes/origin/main
refs/remotes/origin/HEAD         a5a462ab
refs/remotes/origin/development  13d4eec5
refs/remotes/origin/main         a5a462ab
```

`.git/config` has the usual `+refs/heads/*:refs/remotes/origin/*` refspec, an https GitHub origin, no credential helper of its own, and only `branch.main`. So `origin/development` is fetched now, but there is no `refs/heads/development`. (When the rejections happened, `origin/development` was probably missing too; see below.)

### Path by path

| Path | File | What it reads today | Needs the local branch? | What goes wrong |
|---|---|---|---|---|
| Working-branch sync | `git/sync-branch.ts:171-178` | `refs/heads/<wb>` vs `refs/remotes/origin/<wb>` | yes | returns `missing_branch` / `no-local-branch` and never creates it |
| Card worktree, create | `git/worktrees.ts:249-269` (`ensureWorktreeLocked`) | origin's tip from `ls-remote` (Rule B) when it can; otherwise the plain name `<base>` | only when `ls-remote`/fetch fails | `rev-parse development` does **not** fall back to `origin/development`, so with no local branch the code goes on to `createWorkingBranch` (create it from main and push), which can fail into `BaseBranchMissingError` |
| Read-only design checkout | `git/worktrees.ts:490-498` (`readOnlyCheckoutHeld`) | `refs/remotes/origin/<base>` after a fetch, else local `<base>` | when the fetch did not produce `origin/<base>` | throws `BaseBranchMissingError(base, null, …)`, whose message is exactly **"working branch 'development' does not exist in this repo"**: the rejection text seen at 23:44, 23:45 and 07:06/07:07 |
| Finalize, merge | `git/completion.ts:411-422, 462-465` (`baseSha`) | `ls-remote` + fetch **in the runner's private merge repo** (`merge-repo.ts originTipIn`) | no (only `expectedOld`/`casLocalRef` at 482/534 read it, and both skip quietly when it is missing) | `originTipIn` returns `null` for every failure (`ls-remote` refused or offline, origin has no such branch, the commit not fetched) and the caller turns all of them into **"base branch development not found"** |
| Finalize, rebase | `git/rebase.ts:192-230` | `ls-remote` in the worktree | only when origin has no such branch | `base ref X not found` / `baseMissingOnOrigin` (not seen in prod) |
| Clone | `repo/clone.ts:242-292` (`RepoCloner.clone`) | `git clone` creates only origin's HEAD branch locally | — | a working branch other than origin's HEAD is never created locally |
| Known clone (made by hand, by DevOps, or adopted from a repository folder) | `repo/clone.ts:174-189` (`known` branch) + server `workstation-setup.ts:84-115` (`held`) | — | — | `repo.clone` answers "Already cloned" without touching it. When the server already has the clone in `workstation_repos` it does not send `repo.clone` at all |

### What this means for the two production failures

1. **The shift rejections** carry the exact message of the read-only checkout's `BaseBranchMissingError` (no default-branch suffix, no `creating it failed` suffix). The `create` path would have added one of those suffixes. So at that moment the clone had neither a local `development` nor `origin/development`, and the fetch for it did not create it. Later (the ledger answer for GWP-1 and GWP-6: "Let devops pull the working branch") `origin/development` appeared, and this shift's worktree was made from it. A local branch created as soon as the runner first sees the clone would have prevented the rejections. The helper also has to report a **failed fetch** as a failed fetch, not as "does not exist".
2. **The GWP-6 finalize failure** ("base branch development not found") comes from `baseSha` in the private merge repo, which never reads the clone's local branch. A missing local `development` alone cannot cause it. The real cause was one of: `ls-remote` refused or unreachable from the merge repo, origin without the branch, or the fetch into the merge repo failing. The code throws that distinction away. Creating the local branch (required anyway) is not enough on its own to make the GWP-6 retry trustworthy. **This design also splits the finalize message into its real causes**, so that a retry which still fails says why (a credential, the network, or a missing branch).

### Existing behaviour the card's text conflicts with

When the working branch exists nowhere (not local, not on origin), `ensureWorktreeLocked` today **creates it from the project's main branch and pushes it** (`createWorkingBranch`, documented in USER-GUIDE 9.5, with a "Created working branch X from Y" card note and tests in `base-branch.test.ts`/`worktrees.test.ts`). The card says "Never create a branch from main or HEAD as a fallback" and wants the plain error on every path. I asked the owner (non-blocking) whether to keep or remove that feature. **The design keeps it (my recommendation)**, for these reasons: it is a separate, documented feature, and the card's constraint is about how the *new helper* creates a missing local branch. The section "If the owner chooses Remove" gives the small change if the answer differs.

## Options

### A. Fix each caller separately

Patch the sync, the worktree code, finalize and the clone code each with its own fetch-and-create step. Rejected: that makes four copies of the same safety rules (Rule B start sha, no forced move, Rule D record, the lock, home masking), and they will drift apart.

### B. One helper, `ensureLocalBranch`, called by every path (recommended)

One small module owns "create a missing local branch from origin, never touch an existing one". It returns a result value rather than throwing, because the callers report in different ways (the sync returns a state, worktrees throw `BaseBranchMissingError`, finalize returns `fail()`, the clone appends to `detail`).

### C. Make the paths independent of local branches

Every path already works from origin's sha (Rule B), so we could also patch the read-only checkout and stop there. Rejected: the owner asked explicitly for the local branch ("It cannot only work from origin"), the sync's ahead/behind status needs it, and the local branch is what the owner and DevOps see.

## Recommendation: option B

### 1. New module `apps/runner/src/git/local-branch.ts`

```ts
export type LocalBranchResult =
  | { status: 'exists'; sha: string }                       // refs/heads/<b> was there: nothing was done
  | { status: 'created'; sha: string; upstream: boolean; note?: string } // made from origin's tip, tracking origin/<b>
  | { status: 'missing'; reason: 'not-on-origin' | 'no-remote'; message: string } // origin says no / no origin: nothing created
  | { status: 'error'; reason: 'unsafe-name' | 'origin-unreachable' | 'fetch-failed' | 'create-failed'; message: string };

export interface EnsureLocalBranchOpts {
  /** Credentials for origin (same shape as `RemoteAuth`/`GitAuth`); absent: git's own setup. */
  auth?: RemoteAuth;
  /** Home folder masked as `~` in messages (default homedir()). */
  home?: string;
}

/** Takes the clone's repo lock (re-entrant: callers that hold it already just run). */
export function ensureLocalBranch(repoPath: string, branch: string, opts?: EnsureLocalBranchOpts): Promise<LocalBranchResult> {
  return withRepoLock(repoPath, () => ensureLocalBranchLocked(repoPath, branch, opts));
}

/** The plain message (AC4), shared by every caller. */
export const branchNowhereMessage = (b: string): string =>
  `the working branch ${b} exists neither locally nor on origin. Set the working branch in Project settings > Repositories (Change), or change the card's base branch to one that exists`;
```

How `ensureLocalBranchLocked` works, in order:

1. `isSafeGitRef(branch)`, else `error/unsafe-name`.
2. `git show-ref --verify --quiet refs/heads/<b>` succeeds: return `exists` with its sha. **No network call, no change.** This is the only check for an existing branch, so an in-step, behind or diverged branch is never touched (AC5).
3. No `origin` remote: `missing/no-remote` (message: `there is no local branch <b> and the clone has no origin to create it from`).
4. `a = await originAuth(repoPath, opts.auth)` (null means the credential was refused: `error/origin-unreachable`).
5. Rule B: `originTip(repoPath, b, a)`:
   - returns `null` (ls-remote exit 2): `missing/not-on-origin` with `branchNowhereMessage(b)`. **Nothing is created.**
   - throws `GitError`: `error/origin-unreachable`, message `the working branch <b> is not in this clone and origin could not be asked: <first line of git's stderr>`. This must not be reported as "does not exist".
6. `git fetch --no-tags -- origin <b>` with `a.args`/`a.env`; then `hasCommit(repoPath, sha)`. If the commit is missing: `error/fetch-failed` with git's reason.
7. Create, never move: `git branch --no-track -- <b> <sha>`. If it fails and `refs/heads/<b>` now exists, someone else created it in the meantime: return `exists` with that ref's sha and leave it alone. Any other failure: `error/create-failed`.
8. Upstream tracking, the same as `git branch --track <b> origin/<b>`: `git config branch.<b>.remote origin` and `git config branch.<b>.merge refs/heads/<b>`. A failure here (for example a config lock) does not undo the branch: `upstream: false`, with a `note`. **Why not literally `git branch --track <b> origin/<b>`:** gate-fixes-2 Rule B forbids starting from `refs/remotes/...`, which an agent session can write. `--track` refuses a sha start point, so we create the branch at the ls-remote sha and write the two tracking keys ourselves. The end state is the same.
9. Rule D: `recordTip(repoPath, 'refs/heads/<b>', sha, 'created')`, as `createWorkingBranchLocked` already does. The branch is then a tip this runner made, so `trustedLocalBase` and `localOnlyCommits` treat it correctly.
10. Log at INFO: `created the local branch <b> from origin/<b> at <sha7> in <displayDir(repo)>` (log text goes through `displayDir`/`maskHomeIn`; never a URL with credentials).

Every message goes through `maskSecrets` + `maskHomeIn` (use `safeSyncText` from sync-branch.ts, or move it into this module and re-export it).

Never used anywhere: `branch -f`, `reset`, `update-ref` on an existing ref, `branch -D`, create-from-HEAD or create-from-main.

### 2. `BaseBranchMissingError` (worktrees.ts:31): new wording, same class

The constructor's message becomes `branchNowhereMessage(base)`, plus the existing suffixes `; its default branch is 'X'` and `; creating it from the main branch failed: …` when they are set. The class, its fields and the supervisor's `branchProblem` mapping (supervisor.ts:1740-1753) stay as they are. The server and web read the structured `branchProblem` (base, defaultBranch, branches, createFailed), never the message text (`apps/server/src/commands/shifts.ts:1641-1700`, `hygiene.ts:418-423`), so they keep recognising it. Two runner tests assert the old text and must be updated: `worktrees.test.ts:356` and `supervisor.test.ts:652`. The server tests only use their own fixture strings and are unaffected.

### 3. Callers

**a) Sync, `syncWorkingBranchUnlocked` (sync-branch.ts):**
- At the `if (!remote)` branch (line 155): when there is no local branch either and the fetch did not fail, keep `state:'error'` and `reason:'origin-missing-branch'` (no change to the shared enum), but the message becomes `branchNowhereMessage(wb)`.
- Replace the `if (!local)` early return (line 171-178):
  - `input.readOnly`: keep today's early `missing_branch` / `no-local-branch` result, with the message `measured only; there is no local branch <wb> (it is created on the next sync)`.
  - otherwise call `ensureLocalBranch(repoPath, wb, { auth: input.auth, home })` (the lock is already held, and the lock is re-entrant).
    - `created` / `exists`: set `local` to the result's sha and go on to the existing ahead/behind logic. For `created`, the result is `out('updated', \`created ${wb} from origin/${wb}, tracking it\`)` plus a new runner-only field `created: true` on `SyncResult`. (`toRepoSyncStatus` does not copy it, so the wire format does not change. `updated` carries no reason, so `SyncService` no longer logs "left unchanged … reason=no-local-branch".) If the ls-remote sha and `refs/remotes/origin/<wb>` differ (a race), go on with the normal logic. It already handles behind and ahead.
    - `missing` / `error`: early `missing_branch` / `no-local-branch` (keep the code), with the message `there is no local branch <wb> and it could not be created: <result.message>`.
- `SyncService.sync`: when `result.created`, log INFO `created the local working branch <wb> in <remote>`.
- Later syncs find the branch and run unchanged (AC3).
- The existing test `sync-branch.test.ts:243 'no local branch'` encodes the old behaviour and must change: it now expects `created`, a local `only` at origin's tip, and `branch.only.remote=origin`. Add a readOnly variant that keeps the old expectation.
- Note: `runner.ts` also calls `sync.sync` with a release branch (after release prep, line ~4602), so a local release branch will now be created there as well. That is harmless and intended ("any base branch"), but say it in the PR.

**b) Card worktree, `ensureWorktreeLocked` (worktrees.ts):** right before `let startPoint = base;` (line 249), so the card-branch reuse paths above it are unchanged:

```ts
const lb = await ensureLocalBranch(repoPath, base, input.auth ? { auth: (u) => (input.auth as GitAuth)(u) } : {});
if (lb.status === 'error') throw new WorktreeError(lb.message);
// 'missing' (origin says no / no remote): fall through to the existing createWorkingBranch fallback (USER-GUIDE 9.5)
```

Everything after it stays as it is: the card still starts at origin's ls-remote tip, `onFetched` still syncs. The `if (!(await revParse(repoPath, startPoint)))` fallback can now only be reached when the branch exists nowhere, and when it fails it throws `BaseBranchMissingError` with the new wording. `finalize` calls `ensureWorktree` in `reuse` mode for a card branch that exists, so it returns before this point.

**c) Read-only checkout, `readOnlyCheckoutHeld` (worktrees.ts:490):** before choosing `ref`:

```ts
const lb = await ensureLocalBranch(repoPath, base, auth…);
if (lb.status === 'missing') throw new BaseBranchMissingError(base, null, await branchNames(repoPath));
if (lb.status === 'error') throw new WorktreeError(lb.message);
```

Then keep today's logic (fetch, prefer `origin/<base>` detached, else local). This is the path that produced the production rejections.

**d) Finalize (completion.ts + merge-repo.ts):**
- In `baseSha` (completion.ts:411), when there is a remote: after `fetchBase`, call `ensureLocalBranch(repo, base, auth)` (we are under the repo lock via `withMergeRepo`/`merge`). Its `missing` result is a definite answer: return the reason `branchNowhereMessage(base)` when the clone has no local base either. When the clone has a local base that origin lacks, keep today's behaviour of not merging and use `baseMissingOnOrigin(base)` from local-only.ts as the reason. Its `error` result is ignored here: the merge repo does its own lookup below.
- Make the merge repo's lookup say why. Add `originTipInOrWhy(mr, branch, auth): Promise<{ sha: string } | { missing: true } | { error: string }>` to merge-repo.ts, keeping `originTipIn` as a wrapper that returns `sha | null`:
  - ls-remote exit 2: `{ missing: true }`;
  - any other ls-remote failure: `{ error: 'origin could not be asked for <b> from the runner\'s merge repository: <first stderr line>' }`;
  - sha not present after `fetchOrigin`: `{ error: "origin's <b> (<sha10>) could not be fetched into the runner's merge repository: <fetch stderr first line>" }` (keep the `fetchOrigin` result for this).
- Change `baseSha` to return `{ sha } | { why }`. `alreadyLanded` keeps treating any `why` as "not landed". `mergeLocked` replaces `fail('merge', \`base branch ${base} not found\`)` with `fail('merge', why)`. All text goes through `redactSecrets`/`maskHomeIn`.
- `expectedOld` (line 482) is read after `baseSha`, so a branch created there is moved to the merge commit by the existing `casLocalRef`, and the local `development` follows the landing.
- `local-only.ts`: no logic change. `trustedLocalBase` already trusts a branch the helper created, because it is recorded with `recordTip … 'created'`. `baseMissingOnOrigin` is reused as described above.
- `rebase.ts`: no change needed. It reads origin by ls-remote and already reports a failure loudly.

**e) Clone (`repo/clone.ts`):**
- After a successful fresh clone (after `fillClonedSubmodules`, before `repoStartState`), and in the `known` branch (an existing clone made by hand, by DevOps, or an adopted repository folder): when `p.workingBranch` is set and safe, call `ensureLocalBranch(path, p.workingBranch, { auth: async () => probe.auth ?? (await this.authFor(url, p.forge)) ?? { args: [], env: {} } })`. Skip it when `repoStartState` says the repository is empty.
- It never fails the clone (`ok: true` stays). Add to `detail`: `; created the local working branch X tracking origin` / `. The working branch X exists neither locally nor on origin: set it in Project settings > Repositories (Change)` / `. The working branch X could not be checked: <why>`. Keep `detail` under its 2000-character limit (cut it as the submodule text is cut). Log WARN for missing or error.
- **Where "DevOps clone" and "folder adoption" live:** there is no separate adoption code for code clones. `VaultManager.adoptRepository` is for vaults only. DevOps clones with `git clone <url> <dir>` (`devops/guard.ts:670-745`). Clones made by hand or by DevOps are found by the repo scan (`git/repo-scan.ts scanAllRepos`, runner.ts:2867) and matched to the project by remote. After that they reach the runner either as `repo.clone` → the `known` branch above (covered), or not at all when the server already holds them in `workstation_repos` (server `workstation-setup.ts:84-115`). The last case is covered by the other callers: the first shift, read-only checkout, finalize or sync on that clone creates the branch. `SyncService` keeps a persisted target per repository and re-checks it every 10 minutes, so a remembered clone gets it within one interval. No server change is needed. If the owner wants it immediately after a scan, a follow-up could make the runner call `sync.checkAll()` once at start. That is not part of this card.

### 4. Docs

The user-visible text changes, so update USER-GUIDE 9.5 ("A missing working branch"). Add: "If the working branch exists on the git host but not in the workstation's clone, the runner creates the local branch from the host's copy (tracking it) the first time it needs it (a sync, a shift, finishing a card, or the clone). It never moves or replaces a local branch that exists. If the branch exists in neither place, the message reads 'the working branch X exists neither locally nor on origin' and tells you where to set it." No other doc describes the sync's missing-branch state.

### If the owner chooses "Remove it" (createWorkingBranch fallback)

In `ensureWorktreeLocked`, `lb.status === 'missing'` throws `new BaseBranchMissingError(base, null, await branchNames(repoPath))` directly, and the `createWorkingBranch` call (worktrees.ts:262-269) and the `createdBranch` plumbing are removed. Tests in `base-branch.test.ts:56-96` and `worktrees.test.ts:~330-410` that create the branch change to expect the error. USER-GUIDE 9.5 drops the "the runner creates it from the repository's main branch" sentence. Everything else in this design is the same.

## Data model / API

- No server, web or shared-schema change. `RepoSyncReason` keeps its values (`no-local-branch` stays in use for readOnly and creation failures, and `origin-missing-branch` gets a clearer message).
- Runner-only additions: `local-branch.ts` (`ensureLocalBranch`, `LocalBranchResult`, `branchNowhereMessage`), `SyncResult.created?: true`, and `originTipInOrWhy` in merge-repo.ts.

## Risks and traps

- **Never touch an existing branch.** The only check is `show-ref refs/heads/<b>`, before any network call. Lost races resolve to `exists`. There is no delete on failure. This is unlike `createWorkingBranchLocked`, which deletes a branch it made when the push fails. The helper never pushes, so it never needs to.
- **Rule B:** the start sha comes from ls-remote and is checked with `hasCommit` after the fetch, never from `refs/remotes`.
- **Config writes** (`branch.<b>.*`) can meet a sandbox `config.lock` stub. `git()` clears those stubs and retries. A remaining failure only drops the upstream (`upstream:false`). The branch stays.
- **Lock:** always under `withRepoLock(repoPath)`. Every caller already holds it except the clone path and direct calls. Nested calls are fine (the lock is re-entrant via AsyncLocalStorage).
- **Network cost:** one extra `ls-remote` + fetch, only when the local branch is missing (once per clone and branch).
- **Merge conflicts:** GWP-13/GWP-14 also touch `completion.ts`/`merge-repo.ts`. Keep the finalize change small (only `baseSha` and `originTipInOrWhy`).
- **The prod GWP-6 retry might still fail** if the cause is an ls-remote credential problem in the merge repo (`GIT_CONFIG_NOSYSTEM=1` ignores system-level credential helpers; the clone has none of its own). With this design the error then names that cause instead of "not found". Say this in the handoff, so QA reads the new message rather than assuming the branch is to blame.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| Clone with only local main + origin/development: shift starts, works from new local development | 3b (`ensureWorktreeLocked`) and 3c (read-only checkout) create `development` before the base check. The card branch still starts at origin's ls-remote tip, which is the new local tip |
| Finalize merges into development and pushes | 3d: `baseSha` creates the local branch, the merge repo reports real causes, the existing `casLocalRef` moves the local branch to the merge commit |
| Sync creates it once, tracking origin/development, no `reason=no-local-branch`, later syncs fast-forward | 3a (`created` → `updated` + `created:true`, tracking keys written). Later syncs take the unchanged path |
| Missing on both: plain error naming where to set it, nothing created | `branchNowhereMessage` in the helper (`missing/not-on-origin`), the sync (`origin-missing-branch` message), `BaseBranchMissingError` wording, finalize `why`, clone `detail`. The shift-start fallback stays as documented unless the owner chooses "Remove" |
| Existing local branch never reset, forced or recreated; diverged handling unchanged | step 2 of the helper returns before any change. The sync's ahead/behind/diverged code is untouched |
| repo.clone, DevOps clone, adopted folder end with the working branch local, tracking origin | 3e (fresh clone + `known` branch). Clones the server already holds are covered on first use by 3a–3d |
| Unit tests: three cases | see the test plan |

## Test plan (builder; real temp repos with a bare origin, `test/helpers.ts makeRepo`)

New `apps/runner/test/local-branch.test.ts`:
1. Origin has `main` + `development`, clone has only `main`: the result is `created`, `refs/heads/development` equals origin's tip, `git config branch.development.remote` = `origin`, `branch.development.merge` = `refs/heads/development`, and `latestTip` records it as `created`.
2. Origin has only `main`: the result is `missing/not-on-origin`, the message equals `branchNowhereMessage('development')`, and there is no `refs/heads/development`.
3. Local `development` in step, behind (origin moved), and diverged (local commit + origin commit): the result is `exists`, the SHA is the same before and after, and the config is unchanged.
4. An unreachable origin (point `origin` at a missing path): the result is `error/origin-unreachable`, nothing is created, and the message has no home path.
5. Unsafe name (`-x`, `a..b`): `error/unsafe-name`, no git call.

Callers:
- `sync-branch.test.ts`: update `'no local branch'` (now `updated` + `created`, and the reason is absent). Add a readOnly variant (still `no-local-branch`, nothing created). Add a missing-on-both test (`origin-missing-branch`, plain message). Add a second sync after origin moves, which fast-forwards. Add a diverged-local test unchanged.
- `worktrees.test.ts` / `base-branch.test.ts`: a `create` shift on a clone without local `development` succeeds and leaves local `development` at origin's tip. A read-only checkout on the same clone succeeds. The read-only checkout with origin lacking the branch throws `BaseBranchMissingError` with the new text. Update the old text assertion at `worktrees.test.ts:356`.
- `completion-working-branch.test.ts` (or `completion.test.ts`): finalize `merge` into `development` on a clone with only local `main` merges, pushes, and leaves local `development` at the merge commit. With origin lacking the branch it fails with the plain message. Add an ls-remote failure in the merge repo giving the "could not be asked" reason (if a fixture can simulate it cheaply).
- `repo-clone.test.ts`: cloning an origin whose working branch is `development` (`p.workingBranch: 'development'`) ends with local `development` tracking origin. The `known` clone path does the same. An origin without the branch still reports `ok: true` with the hint in `detail`.
- `supervisor.test.ts:652`: update the expected rejection text.
- Run `sync-branch`, `base-branch`, `worktrees`, `completion*`, `repo-clone` and `supervisor` with the hang limit. Integration and E2E tests are not needed (runner-only, no UI).

On the production workstation after the release (QA/owner): the first sync gives the GuildwiseHQ and guildwise-cloud clones a local `development`. Retry GWP-6's finalize: it merges and pushes, or else the new message names the real cause. A shift on a development-based card starts without `worktree_failed`.
