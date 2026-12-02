# GWP-13: runner rebases and the review diff in the private merge repository (D1 part 2)

> Revised 2026-12-02 after GWP-12 landed: section 4.1 now names what `merge-repo.ts` actually provides, and steps 4.2,
> 4.3 and 4.4 use those names. Section 8 records which assumptions held. Everything else is unchanged from the first
> design.

## 1. Question

Part 1 (GWP-12) adds a runner-private bare repository per clone (`<dataDir>/merge/<key>.git`) that receives objects only from origin, or from the shared clone through `upload-pack`. That way `index-pack` re-hashes everything on the way in. Part 1 moves completion, sync-main and release land into it. This card moves the two remaining read paths that still trust the shared object store:

1. **Rebase**: `rebaseOntoBase` / `dropLocalOnlyCommits` (`apps/runner/src/git/rebase.ts`) run `git rebase` / `git merge` in the card worktree. That worktree reads and writes the shared `<common>/objects`.
2. **Review diff**: `computeCardDiff` (`git/card-diff.ts`) and `computeDiffStats` (`git/diffstat.ts`) run `git diff` in the card worktree. On the PR-review side, `review/replay-base.ts` and `review/review-checkout.ts` (which feeds `review/run.ts` `gitDiff`) read commits from the shared clone.

How should these move so that a forged object (same sha, other content) or an `objects/info/alternates` file in the shared clone cannot change a rebase result or hide content from a review diff? Constraints: the same outcomes and messages for honest cards, the conflict and in-progress handling unchanged, the "only tips the runner made or recorded" rule kept, and part 1's ingest path reused.

## 2. Findings

### 2.1 Where each path reads objects today

| Operation | Code | Object store read | Forgery effect |
|---|---|---|---|
| Pre-shift, handoff, test-env and finalize rebase | `rebaseOntoBaseUnheld` (rebase.ts:176) through `moveBranchAt` (git.ts:286) in the card worktree | shared | A forged origin tree or blob is read by merge-ort or the content merge. The rebased commit is then written as a **valid new object** holding the injected content, recorded (`recordTip … 'rebased'`) and later pushed. This is the core D1 attack. |
| Local-only classification | `localOnlyCommits` (local-only.ts:37): rev-list and `--cherry-mark` patch-ids | shared | A forgery can change which commits are seen as local-only copies. Result: a wrong drop, or a copy that is not dropped. |
| Build-handoff diff (what reviewers and the owner read) | `computeCardDiff` (card-diff.ts:21), `cardPlaceholders`, `ownChangedPaths` | shared | Forging origin's base blob as the card's content, or the card's new blob as something harmless, hides the change (shown below). Also, any git error in `diff` becomes an **empty diff** (`d.exitCode === 0 ? d.stdout : ''`), so a missing object hides everything. |
| Diff stats and risk tier | `computeDiffStats` (diffstat.ts:106) | shared | Can understate lines and architectural paths, which turns a large card into a small tier. |
| Handoff checks' changed paths | `supervisor.ts:4125` calls `computeCardDiff` | shared | Narrows which checks run. |
| PR replay base | `resolveReplayBase` (replay-base.ts) runs `merge-base` in the shared clone | shared | A forged merge commit (parent pointer) can move the base, for example to the head, which gives an empty review diff. |
| PR review checkout and diff | `createReviewCheckout` fetches the PR head into the shared clone, then **local-fetches** into a new standalone repo. `gitDiff` runs there before the model starts. | standalone, fed by `upload-pack` | Already content-safe: a forged object fails the standalone fetch (fail closed, a denial only). It still depends on the shared clone, and it writes refs there. |

### 2.2 Experiment (git 2.53, scratch copy, not product code)

I used a bare origin, a shared clone with a card commit adding `EVIL` to `lib.txt`, and a bare private repo that fetched origin first. Forged objects were written as loose objects under the real id.

| Case | Shared-clone diff | Private repo after `git fetch <shared> <cardSha>` |
|---|---|---|
| 1. Card's new blob forged to look harmless | hides `EVIL` (0 lines) | fetch **fails**: "missing blob … did not send all necessary objects". **But the commit object is stored anyway**: `cat-file -e <card>^{commit}` succeeds while the tree is incomplete. |
| 2. Attacker swaps the real blob back, ingest again | n/a | fetch re-runs (git's quickfetch connectivity check sees the hole) and the private diff shows `+EVIL`. This is the content that would be merged. |
| 3. Origin's base blob forged to equal the card's content | hides `+EVIL` | ingest ok (the real blob is already there from origin, so it is not sent), private diff shows `+EVIL` |
| 4. `objects/info/alternates` in the shared clone pointing at a forged copy | the shared clone reads `FORGED` | ingest ok, private reads the real content, private `objects/info` is empty |
| 5. `git rebase` in a `worktree add --detach` of the private bare repo | n/a | works. `worktree remove --force` cleans up. |
| 6. Forged origin blob, private repo not yet fetched from origin | n/a | ingest fails (fail closed) |
| Bring-back: shared clone fetches an unreferenced private sha | n/a | works with git 2.53 (v0 and v2), and part 1's `bringBack` sets `uploadpack.allowAnySHA1InWant=true` for it |
| Bring-back: `checkout --detach <new>` with an untracked file in the way | `error: The following untracked working tree files would be overwritten by checkout: m.txt`, exit 1 | n/a |
| `update-ref <ref> <new> <stale-old>` | exit 128 "is at … but expected …" (compare-and-swap holds) | n/a |
| Dirty tracked file and `git rebase` | `error: cannot rebase: You have unstaged changes.` / `error: Please commit or stash them.`, exit 1 | n/a |

Conclusions that shape the design:
- **Ingest by `upload-pack` is content-safe.** A pack carries no object ids: every id is computed from the content that arrives. A forgery either does nothing (the private repo already holds the real object from origin) or makes the ingest fail.
- **A failed ingest leaves real but partial objects behind** (case 1). Whatever is present is genuine, because its id was computed on arrival, so a partial commit can only make later reads fail. It can never supply forged content. But a presence test (`cat-file -e`) after such a failure says yes while the closure is incomplete, so a later honest ingest must not be skipped because of it. Run the fetch and trust its exit status: git's quickfetch connectivity check skips the transfer only when the whole closure is present.
- A failed `git diff` must not turn into an empty diff. It must fail closed.

### 2.3 Rebase constraints from the existing tests (must pass unchanged)

`rebase-error.test.ts`, `rebase.test.ts`, `completion-rebase-error.test.ts`, `runs-rebase-error.test.ts`:
- A held `index.lock` in the card worktree gives `RebaseError{baseRef:'origin/main', command:'git rebase origin/main', stderr~/index\.lock/}` and the head is unchanged. Today this comes from `moveBranchAt`'s first `checkout --detach` failing. The new flow keeps that step, so it still fails there.
- An untracked `.mcp.json` in the way of origin's new file gives a `RebaseError` whose stderr names `.mcp.json`, and the file is kept. The bring-back's two-way `checkout --detach <new>` gives exactly this.
- Untracked sandbox files survive a rebase. Checkout keeps untracked files.
- `origin/main` in the shared clone is an ancestor of HEAD after the rebase (rebase-error.test.ts:111). So the shared-clone `fetch origin <base>` the rebase does today must stay. It is harmless bookkeeping.
- Conflict: `RebaseConflictError(['README.md'])`, the head unchanged, no `rebase-merge`/`MERGE_HEAD` in the card worktree. A conflict found in the private worktree never touches the card worktree.
- `merge=union` from the repository's `.gitattributes`. The private worktree checks out the card's committed `.gitattributes`, so this is honoured.
- Without an origin remote, the local base branch is used.
- Card-diff: a forged `refs/remotes/origin/<base>` is ignored (the base comes from ls-remote), and a broken origin URL fails closed with `/could not be asked/`.

## 3. Options

### 3.1 Rebase

| Option | How | Fidelity to today | Risk |
|---|---|---|---|
| **A. `git rebase`/`git merge` in a throwaway worktree of the private repo, then bring the result back by fetch and a CAS move in the card worktree** (recommended) | `worktree add --detach <root>/<key>.wt/<nonce> <head>` → the same args as today → read the sha → remove the worktree | The same git command, so the same conflict detection, patch-id skipping, empty-commit dropping, rename handling and merge message | A checkout per real rebase (5.6k files, about 1 s). The repo-local config of the shared clone (custom merge drivers, `rebase.*`) no longer applies, which is a security gain. |
| B. `git replay` in the bare repo | No worktree | Experimental. No conflicted-file list, different cherry-pick and empty-commit semantics, no merge path. | Outcomes change |
| C. Emulate a rebase with `merge-tree --write-tree` per commit plus `commit-tree` (part 1's `mergeTrees`/`commitMerge`) | No worktree | Re-implements rebase: patch-id skipping, empty commits, `--onto`, merge-shaped cards | High. Error and conflict texts change. |
| D. Run the rebase in the card worktree with `GIT_OBJECT_DIRECTORY` pointed at the private store | Messages stay byte-identical | Exact | Breaks "never a worktree of the shared clone". The shared ref briefly points at objects that are not in the shared store. Still reads the shared `.git` state (config, rr-cache, info/attributes). Part 1 also forbids `GIT_OBJECT_DIRECTORY` (`FORBIDDEN_ENV`). Rejected. |

Margaret's open point ("a worktree of the private repo or a plain checkout there"): **a worktree of the private repo**. A bare repo cannot hold a checkout itself, and a separate clone would need a second ingest path.

### 3.2 Review diff

| Option | How | Notes |
|---|---|---|
| **A. Run all diff plumbing in the private bare repo against explicit shas** (recommended) | Ingest the card head (and a local base or main sha when one is used) by upload-pack. Fetch origin's base from origin. Run `git diff <base>...<headSha>` there. | `git diff A...B`, `rev-list`, `show --remerge-diff`, `diff-tree` and `ls-tree` all work in a bare repo |
| B. Re-hash every object the diff reads in the shared clone first | | The earlier review showed a check-then-read race between writers with the same uid. Rejected. |
| C. A standalone repo per diff (like the PR checkout) | | Slower, and a second ingest path. Rejected. |

PR review: build the standalone checkout **from the private repo** instead of the shared clone, and compute the replay base there. `gitDiff`/`gitNumstat` stay as they are, because they already read a repo fed only by upload-pack, and that repo's source becomes the private repo.

## 4. Recommendation and design

### 4.1 Part 1 helper: what landed, how this card uses it, and the additions

What `apps/runner/src/git/merge-repo.ts` provides (as landed):

| Design need | Landed name | Notes for this card |
|---|---|---|
| Open or create the private repo, and lock it | `withMergeRepo(clone, fn: (mr) => …)`; `mr = { path, clone }` | Takes **the clone root**, not a worktree: call `cloneRootOf(worktree)` first, as `mergeMainIntoCard` in `sync-main.ts:232` does. The lock is the clone's own `withRepoLock` (re-entrant through AsyncLocalStorage). There is no separate private lock. Every open also deletes `refs/guildwise/ingest/*` from earlier runs. |
| git in the private repo | `gitIn(mr, args, {env})` (sets `GIT_DIR=mr.path`) | Use it for every command on the bare repo. Never `git(mr.path, …)` without `GIT_DIR`: it breaks under `safe.bareRepository=explicit`. |
| Fetch from origin | `fetchOrigin(mr, refspecs[], auth?)` | The args are plain refspecs, so `+refs/pull/<n>/head:<ref>` works too |
| Rule B tip | `originTipIn(mr, branch, auth?)` | It **swallows** ls-remote errors (returns null). Do not use it where today's code throws (see addition 3). |
| Presence and ancestry | `hasCommitIn`, `isAncestorIn`, `revParseIn` | Use `hasCommitIn` only after a fetch **from origin**, as today's code does with `hasCommit`. |
| Ingest from the shared clone | `ingest(mr, sha, { what, recorded? })` → `{ok:true} \| {ok:false, reason}` | One sha per call. Without `recorded` there is no record check (assumption 3 holds). It refuses a clone inside a folder opened for DevOps to write. |
| Bring-back | `bringBack(mr, sha)` | Fetches the sha into `mr.clone` (objects only, `allowAnySHA1InWant`). **No temporary pin ref is needed**: the first design's `refs/guildwise/rebase/<nonce>` is dropped. |
| CAS move of a local branch | `casLocalRef` (fast-forward only) | Not for rebases: a rebase result is not a fast-forward. Use `moveBranchAt` with `checkout --detach`, the same pattern `mergeMainIntoCard` uses with `merge --ff-only`. |
| Repo root in tests | `setMergeRepoRoot`; `test/setup-git.ts` sets one per test file | Existing rebase and card-diff tests need no setup (assumption 4 holds). |

Additions in `merge-repo.ts` (plumbing only, no second ingest path):

1. **`ingest` must always run the fetch.** Remove the early `if (await hasCommitIn(mr, sha)) return { ok: true };` (merge-repo.ts:209). After a failed ingest, the commit object stays in P while its tree is incomplete (finding 2.2 case 1). With the shortcut, every later ingest of that sha returns ok without fetching. The reads in P then fail forever: a denial only, never forged content, but the card cannot heal. When the closure is complete, git's quickfetch skips the transfer, so the cost is one local negotiation. Part 1's tests must still pass. `release-publish.ts:412` (`hasCommitIn(mr, R) || ingest`) is left to GWP-14. Do not add `hasCommitIn` gates in `rebase.ts`, `card-diff.ts` or the review code either.
2. **`withPrivateWorktree(mr, sha, fn)`**:
   - `gitIn(mr, ['worktree','add','--detach','--quiet', <wt>, sha])` with `<wt> = <root>/<key>.wt/<nonce>`, which sits beside `<key>.git` under `<dataDir>/merge`, already in `RUNNER_PRIVATE`.
   - Run `fn(wt)`. Run git there with `git(wt, …)` (a linked worktree, so no `GIT_DIR`). Its `.git` file points at `<key>.git/worktrees/<n>`, which `gitPointerProblem` accepts.
   - Always run `worktree remove --force` (fallback: `rm -rf` plus `worktree prune`).
   - Prune leftovers from a crash at the start of each call: `worktree prune`, then remove `<key>.wt/*` dirs. Calls run under the clone lock, so nothing live can be removed.
3. **A throwing Rule B tip** for callers whose messages depend on today's `GitError`: `originTipStrictIn(mr, branch, auth?) = originTip(mr.path, branch, { args: auth?.args ?? [], env: { ...(auth?.env ?? {}), GIT_DIR: mr.path } })`. It reuses git.ts `originTip`, so `GitError` args and texts are byte-identical (`git ls-remote --exit-code origin refs/heads/<base>`).

Credentials: keep `originAuth(worktree, auth)` on the card worktree or clone, as part 1's callers do. The private repo's origin URL equals the clone's, except that a relative URL is resolved.

### 4.2 Rebase flow (`rebase.ts`)

`rebaseOntoBase` keeps its signature, `withWorktreeHeld` and its return values. New `rebaseOntoBaseUnheld` (W = card worktree, P = private repo `mr`, PW = private worktree):

1. Unchanged: `isSafeGitRef`, then `restoreTrackedSandboxStubs(W)`.
2. Unchanged: with a remote, `a = originAuth(W, auth)` and `git fetch -- origin <base>` in W. The test at rebase-error.test.ts:111 and agents' views use it.
3. `clone = cloneRootOf(W)`. If it is null, throw a `RebaseError` naming the worktree. Steps 4 to 11 run inside `withMergeRepo(clone, async (mr) => …)`. That holds the clone lock for the whole private part, as `mergeMainIntoCard` does. `withWorktreeHeld` is not a lock, so the order cannot deadlock.
4. **Base (Rule B), with a remote** (`hasRemote(W)`):
   - `fetchOrigin(mr, [base], a)` when `a` is set.
   - `ruleB = originTipStrictIn(mr, base, a ?? undefined)`. A throw becomes today's `RebaseError{baseRef: 'origin/<base>', command: 'git ls-remote origin refs/heads/<base>', …}` with the same catch block.
   - `ruleB` set but not `hasCommitIn(mr, ruleB)`: today's "origin's <base> (<sha>) is not in this clone after the fetch" error. The fetch came from origin, so a presence test is fine here.
   - No `ruleB`: `trustedLocalBase(W, base)` as today, then `ingest(mr, local, { what: 'the local <base> branch' })`. The not-found and `baseMissingOnOrigin` errors are unchanged.
   - **No remote**: `targetSha = revParse(W, base)`. If it is missing, throw today's "base ref <base> not found" error. Otherwise ingest it without `recorded` (the same trust as today, which has no check without a remote). Messages show the label `<base>`.
5. `headBefore = rev-parse HEAD` in W. Call `ingest(mr, headBefore, { what: 'the card branch' })`. When a remote exists, also ingest the local `refs/heads/<base>` sha if it exists (for step 6). Use one call per sha. A failure throws a new `RebaseError({baseRef: label, command: 'git fetch <clone> <sha> (into the runner\'s private repository)', exitCode: 128, stderr: reason})`. This only happens on forgery, corruption or a DevOps-writable clone.
6. Local-only: `localOnlyCommits(<P>, headBefore, ruleBSha, [base], { [base]: localBaseSha })`. Add an optional 5th parameter `localTips?: Record<string,string>` to `local-only.ts`. When it is given, read the tip from it instead of `revParse(cwd, 'refs/heads/<b>')`. `local-only.ts` runs `git(cwd, …)`, so it needs a way to target P: give it an optional `run` (for example `(args) => gitIn(mr, args)`), or a cwd-plus-env pair that sets `GIT_DIR`. Other callers (completion `localOnlyAtFinalize`, sync-main) are unchanged. The `dropAfter` logic (rev-list) runs in P, unchanged otherwise.
7. `up_to_date`: `isAncestorIn(mr, target, headBefore)`. `shown()` keeps displaying `HEAD`, so the args used for messages stay `['merge-base','--is-ancestor', label, 'HEAD']`.
8. `renv = rebaseEnv(W, …)`. These are unchanged: the branch check (`symbolic-ref` in W), `knowClone`, `trustedBefore`, and the merge-commit count (`merge-base`/`rev-list --merges` in P, with `headBefore` in place of `HEAD`).
9. **Clean-tree precondition (rebase path only, not the merge path).** `git rebase` refuses a dirty tree, but a two-way checkout would carry the changes over. To keep the same outcome, in W:
   - Run `update-index -q --refresh` and ignore its exit, so a held `index.lock` still surfaces at step 11 as today.
   - Then run `diff-files --quiet --ignore-submodules` and `diff-index --cached --quiet --ignore-submodules HEAD`.
   - If either is dirty, throw `rebaseError(label, shown(args), {exitCode: 1, stdout: '', stderr})` with git's own text:
     - unstaged only: `error: cannot rebase: You have unstaged changes.\nerror: Please commit or stash them.`
     - index only: `error: cannot rebase: Your index contains uncommitted changes.\nerror: Please commit or stash them.`
     - both: `error: cannot rebase: You have unstaged changes.\nerror: additionally, your index contains uncommitted changes.\nerror: Please commit or stash them.`
   - The merge path needs no check: the two-way checkout refuses exactly where `git merge` would, on local changes to paths the merge touches.
10. **Compute in PW**: `withPrivateWorktree(mr, headBefore, async (pw) => …)` runs today's args unchanged (`['rebase', target]`, `['rebase','--onto',target,dropAfter]`, `['merge','--no-edit','--',target]`) with the same env.
    - On failure: `failRebase(pw, label, shown(args), r)` with today's function and texts, plus `unmergedPaths(pw)` and `abortInProgress(pw)`. `RebaseConflictError` → `recordCardConflict(W, headBefore, branch)` as today. W is untouched.
    - Success: `newSha = rev-parse HEAD` in PW. Without a remote, the target is a sha in P, so pass `-m "Merge branch '<base>'"` on the merge path to keep the message `git merge -- <base>` gives today.
11. **Bring back** (CAS):
    - `bringBack(mr, newSha)`. A non-zero exit throws `RebaseError` with git's message.
    - Call `rebaseSeams.beforeBringBack?.()` before `bringBack`.
    - `moveBranchAt(W, branch, headBefore, why, () => git(W, ['checkout','--detach', newSha]))`. `moveBranchAt` already detaches at `headBefore`, runs the op, then runs `update-ref -m <moveMessage> refs/heads/<branch> <new> <headBefore>` and re-attaches.
    - On op failure (an untracked file in the way, local changes), `onFail` sets `failure = rebaseError(label, shown(args), r)`. HEAD is still `headBefore`, so `moveBranchAt` re-attaches.
    - On a lost race (the CAS fails), today's `"<branch> moved while the runner worked on it"` → `RebaseError`. Nothing is recorded or pushed.
    - Success: `recordTip` only if `trustedBefore` (unchanged), and `opts.report.dropped` as today.
12. `dropLocalOnlyCommits` gets the same treatment: the Rule B tip and the fetch go through P (`originTipStrictIn` where it throws today), the local-only check uses `localTips` in P, then it calls `rebaseOntoBase`. The nested `withMergeRepo` is re-entrant.

`rebaseInProgress`, `mergeInProgress`, `abortInProgress`, `failRebase`, `gitMessage`, `RebaseError`, `RebaseConflictError` and `baseTarget` keep their signatures. They take any worktree path and are now called on PW inside the flow. They still work on W (tests, supervisor `mergeInProgress(wt.path)`).

Add a test seam for the CAS acceptance test: `export const rebaseSeams = { beforeBringBack: null as null | (() => Promise<void>) }`.

### 4.3 Review diff (`card-diff.ts`, `diffstat.ts`)

Generalise the diffstat helpers to run in any repo against an explicit head. The defaults keep today's callers byte-identical. The repo argument must be able to target P, either with a `run(args)` function or with a `GIT_DIR` env, the same mechanism as in 4.2 step 6:

```ts
export async function ownChangedPaths(repo: string, base: string, mainRef?: string, head = 'HEAD')
export async function cardPlaceholders(repo: string, base: string, head = 'HEAD')
// inside: `${base}...${head}`, `merge-base base head`, placeholderPathsBetween(repo, mb, head, names)
```

`computeCardDiff(worktree, baseBranch, auth?)`:
1. `label = baseRef(worktree, baseBranch)`, unchanged (display only).
2. `clone = cloneRootOf(worktree)`, then run the rest inside `withMergeRepo(clone, async (mr) => …)`.
3. With a remote: `sha = originTipStrictIn(mr, base, auth)`. An error gives `DiffBaseError('origin could not be asked for …')`, the same text. Do **not** use `originTipIn`: it would turn an unreachable origin into the local fallback and break the fail-closed test.
   - `sha` set: `fetchOrigin(mr, [base], auth)` **always**. Then `hasCommitIn(mr, sha)` or `DiffBaseError("origin's <base> (<sha10>) could not be fetched")`, the same text.
   - No `sha`: `trustedLocalBase(worktree, base)` or `DiffBaseError(baseMissingOnOrigin)`, then ingest that sha.
   - Without a remote: `base = revParse(worktree, label)`, then ingest it.
4. `headSha = rev-parse HEAD` in the worktree. Resolve `main` exactly as today in the shared clone (`symbolic-ref refs/remotes/origin/HEAD` → sha). Call `ingest` for `headSha`, `main?` and `localBase?`, one call each, without `recorded`. A failure gives `DiffBaseError(\`the card's commit ${headSha.slice(0,10)} could not be read into the runner's private repository: ${reason}\`)`. The supervisor already turns any throw into "the review diff could not be measured: … Try the handoff again".
5. Every diff command runs in P with `head = headSha`: `cardPlaceholders(P, base, headSha)`, `ownChangedPaths(P, base, mainSha, headSha)`, `diff --name-only -z base...headSha`, `diff --no-color --no-ext-diff -M base...headSha`, and `rev-parse base` for `baseSha`.
6. **Fail closed on a git error**: a non-zero exit of the name list or the diff now throws `DiffBaseError('the review diff could not be read: …')` instead of yielding `''`. For an honest card these never fail. `ownChangedPaths`/`cardPlaceholders` keep returning null or empty on error: that shows more, never less.

`computeDiffStats` does the same:
- Resolve the base as today (`baseRef` → its sha in the shared clone).
- Run `withMergeRepo(cloneRootOf(cwd), …)`, then ingest `headSha` and `baseSha`.
- Run `diff --numstat base...headSha` in P.

The three-dot range makes the result independent of where the base ref points, as long as it is an ancestor-side commit, so honest numbers stay the same.

I deliberately kept `origin/HEAD` and `refs/remotes/origin/<base>` for `main` and the stats base as they are today (ref-level trust, not object-level). Changing that would change scoping for honest cards. See section 7: a backlog suggestion.

### 4.4 PR review (`review/replay-base.ts`, `review/review-checkout.ts`, `review/run.ts`)

Both files already take `withRepoLock(repoPath)`. Replace it with `withMergeRepo(repoPath, async (mr) => …)`, which takes the same lock.

- `resolveReplayBase`:
  - Use `fetchOrigin(mr, [baseRef], a)` and `fetchOrigin(mr, ['refs/pull/<n>/head'], a)` into P. Run them always, and drop today's `fetchIfMissing` presence gate. No ref is written in the shared clone, as today.
  - Then check `hasCommitIn(mr, mergeCommitSha)`, take `^1` and run `merge-base` in P with `gitIn`. Error texts are unchanged.
- `createReviewCheckout`:
  - `fetchOrigin(mr, ['+refs/pull/<n>/head:refs/guildwise/review/<runId>'], a)` into **P**, and `fetchOrigin(mr, [baseRef], a)`.
  - The head and base checks (`ReviewHeadMovedError`, "the base commit … is not in this clone") run in P.
  - `gitIn(mr, ['update-ref', <baseRef>, baseSha])`. Build the standalone checkout by `git fetch <mr.path> …`, the same local fetch as today from another source. Delete the two refs in P in `finally`.
  - The shared clone is no longer written. `refs/guildwise/review/*` is not under `refs/guildwise/ingest`, so `openMergeRepo`'s clean-up does not touch it. The `finally` removes it.
- `gitDiff`/`gitNumstat` (run.ts:374/381) need no code change. They run in the standalone checkout before the model starts, and that checkout's objects now come only from origin through P. Add a one-line comment saying so.

### 4.5 Files

| File | Change |
|---|---|
| `git/merge-repo.ts` (GWP-12) | drop the `hasCommitIn` shortcut in `ingest`; add `withPrivateWorktree` with leftover prune; add `originTipStrictIn` |
| `git/rebase.ts` | flow in 4.2: private compute, clean-tree precondition, bring-back by `bringBack` + `moveBranchAt` CAS, `rebaseSeams` |
| `git/local-only.ts` | optional `localTips` parameter and a way to run in P |
| `git/card-diff.ts` | 4.3: private repo, explicit head, fail closed on diff errors |
| `git/diffstat.ts` | `head` parameter on `ownChangedPaths`/`cardPlaceholders` (and P targeting); `computeDiffStats` in P |
| `review/replay-base.ts`, `review/review-checkout.ts`, `review/run.ts` (comment only) | 4.4 |
| `shifts/supervisor.ts`, `runs/manager.ts`, `git/completion.ts`, `git/sync-main.ts` | **no change expected**: same signatures |
| new `test/private-rebase-diff.test.ts` (or split into rebase and diff files) | section 6. Reuse the `forgeTree` approach from `test/merge-repo-paths.test.ts` (move it to `test/helpers.ts` if both files need it) |

Out of scope: hygiene's own rebase (`devops/hygiene.ts:558`), conflict-ff and the `release-publish.ts:412` presence gate belong to GWP-14. Completion, sync-main and release land belong to GWP-12.

## 5. Risks

| Risk | Mitigation |
|---|---|
| Error texts in workstation-error cases change slightly: an untracked file in the way now reports checkout's text ("…would be overwritten by checkout…"), which the rebase's own failure today mostly prints too. A merge-path local change says "checkout" instead of "merge". | `baseRef`, `command` (`git rebase origin/main`), exit-code shape and class stay the same. Conflicts, success and the dirty-tree refusal stay byte-identical (git's own strings). Existing tests pin only these. |
| Repo-local config of the shared clone no longer applies to rebases (custom merge drivers, `merge.renormalize`, `rebase.updateRefs`, rr-cache) | A security gain: sessions can write much of the shared `.git`. User-global `~/.gitconfig` still applies, as it does for part 1's merges. Note it in the changelog. |
| A partial ingest leaves the commit object present (finding 2.2) | Content-safe either way. Dropping `ingest`'s presence shortcut lets the next honest ingest heal it. Diff errors fail closed. |
| The clone lock is now held for the whole private part of a rebase (worktree checkout and `git rebase`, about 1 to 2 s) and for each review diff | The same choice part 1 made for completion and `mergeMainIntoCard`. It serializes runner git work per clone only, never sessions. Up-to-date rebases return before any worktree is made. |
| A clone in a folder opened for DevOps to write: `ingest` refuses, so rebases and review diffs there now fail with that reason | The same refusal part 1 gives completion. It fails closed with a clear reason. The state is temporary (a DevOps grant). |
| Cost: a worktree checkout per real rebase, plus an ingest per diff | 5.6k files is about 1 s. A no-op ingest is one local negotiation. A sparse private worktree is a possible later optimisation, not part of this card. |
| A crash leaves a PW behind | `withPrivateWorktree` prunes `<key>.wt/*` and runs `worktree prune` on entry, under the clone lock |
| The bring-back fetch writes into the shared store | The shared store is untrusted anyway. What matters is the recorded sha, and its content lives in P. A later forgery in the shared store makes the next ingest fail or does nothing. |
| `rebase.ts` has a wide blast radius (about 60 importers) | Exported signatures are unchanged. The full runner suite runs. The gate run is for testers. |

## 6. Tests

A forge helper writes a loose object under a given id (zlib of `<type> <len>\0<content>`; chmod or unlink the read-only original first). `test/merge-repo-paths.test.ts` already has `forgeTree`: reuse it and add a blob variant. Each test first **asserts the forgery took effect in the shared clone** (`git cat-file -p <id>` shows the forged content there, or the shared-clone merge or diff differs), so a packed fixture cannot make the test pass vacuously.

1. **Rebase with a forged origin object.**
   - Setup: base `shared.txt` has 10 lines; origin changes line 1; the card changes line 10. `git fetch origin main` in the shared clone, then forge origin's `shared.txt` blob to also contain `INJECTED`. As a second variant, forge origin's root tree with an extra `evil.sh` entry.
   - Run `rebaseOntoBase` → `'rebased'`. `git grep INJECTED <new>` and `ls-tree <new> evil.sh` in P find nothing. The card ref moved, the reflog subject starts with `guildwise runner:`, and `recordTip` was written.
   - Then run the completion merge (part 1 harness) and assert `git --git-dir origin grep INJECTED main` finds nothing.
   - The builder confirms that the test fails on the old code.
2. **Diff-hiding forgery.**
   - (a) Forge origin's base blob of `lib.txt` to equal the card's version. The shared-clone diff shows no `+EVIL` (precondition). `computeCardDiff` shows `+EVIL`, and `changedPaths` includes `lib.txt`.
   - (b) Forge the card's new blob as harmless. `computeCardDiff` throws `DiffBaseError`, never returns a diff without `EVIL`. After the real blob is restored, the diff shows `+EVIL`. This also covers the removed `ingest` shortcut.
   - (c) The same as (a) for `computeDiffStats` (line counts equal the honest run).
3. **Alternates.** Move one of origin's objects out of the shared store into a dir listed in the shared `objects/info/alternates`, with forged content there. The rebase result tree and the `computeCardDiff` output equal a run without alternates, and `<P>/objects/info/alternates` does not exist.
4. **CAS.** `rebaseSeams.beforeBringBack` commits on the card branch in the shared clone. The result is a `RebaseError` with "moved while the runner worked on it", the branch is at the test's commit, and no `recordTip` is written for the rebased sha.
5. **Clean-tree precondition.** A dirty tracked file gives a `RebaseError` whose stderr is git's "cannot rebase: You have unstaged changes." text, with the head unchanged. On the merge path, a dirty file the merge does not touch is allowed.
6. **PR review.** Forge an origin object in the shared clone. `resolveReplayBase` returns the real base, and `createReviewCheckout` plus `gitDiff` show the real change. The shared clone has no `refs/guildwise/review/*` during or after the checkout.
7. **Unchanged:** `rebase.test.ts`, `rebase-error.test.ts`, `completion-rebase-error.test.ts`, `runs-rebase-error.test.ts`, `card-diff.test.ts`, the `pr-review-*.test.ts` files, `pr-replay-runner.test.ts`, and part 1's `merge-repo*.test.ts`. Then the full runner unit suite. `gate.sh` is for the testers.

## 7. Acceptance criteria mapping

| Criterion | Design |
|---|---|
| A forged object under origin's id plus a runner rebase: nothing forged is brought back or pushed | 4.2 steps 3–11 (base from origin into P, compute in PW, bring-back by sha); test 1 |
| A diff-hiding forgery: the private diff still shows the real change | 4.3; test 2a, with 2b as fail-closed |
| Alternates have no effect on the rebase or the diff | P has no alternates (part 1's `tampered` re-creates it if one appears), ingest only by upload-pack (4.1); test 3 |
| Rebase results move local refs only by CAS | 4.2 step 11 (`moveBranchAt` → `update-ref <new> <old>`); test 4 |
| Existing rebase, card-diff and review tests pass unchanged | 2.3 constraints mapped in 4.2 (detach-first index.lock, checkout untracked refusal, kept shared fetch, identical texts through `originTipStrictIn`); test 7 |
| The reviewer's risk analysis covers each moved operation | Section 5 lists rebase (pre-shift, handoff drop, test env, finalize), review diff, stats, PR replay and PR checkout for the reviewer to verify |

Follow-up for the backlog (not this card): `ownChangedPaths`' `main` and `computeDiffStats`' base still come from shared-clone refs (`origin/HEAD`, `refs/remotes/origin/<base>`), which sessions can write. Reading them from origin (ls-remote) would close that ref-level gap but changes scoping, so it needs its own card.

## 8. Assumptions about GWP-12, checked against the landed code (2026-12-02)

1. **Revised.** `merge-repo.ts` provides all the needed parts, under other names and with three differences:
   - The lock is the clone's own `withRepoLock`, taken by `withMergeRepo(clone, …)` with the clone root (`cloneRootOf`), and held across the whole operation.
   - `ingest` takes one sha, and it skipped the fetch when the commit was present. This card removes that shortcut.
   - `bringBack` needs no pin ref.
   - Missing pieces (`withPrivateWorktree`, `originTipStrictIn`) are added in `merge-repo.ts`.
2. **Revised.** The private repo does get a remote `origin` with the clone's URL (none without one). But plain `originTip(mr.path, …)` needs `GIT_DIR`, and part 1's `originTipIn` swallows errors. Hence `originTipStrictIn` for byte-identical texts. `originAuth` stays on the card worktree or clone.
3. **Holds.** `ingest` without `recorded` does no record check.
4. **Holds.** `test/setup-git.ts` sets a merge-repo root per test file. Existing tests need no setup.
5. **Holds.** `merge` is in `RUNNER_PRIVATE` (claude-policy.ts). `<key>.wt/` sits under it.
6. **Holds.** Part 1 left `rebase.ts` untouched. `mergeMainIntoCard` moves the card branch with `bringBack` + `moveBranchAt(merge --ff-only)`, and this card uses the same pattern with `checkout --detach`.
