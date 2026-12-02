# D1 part 3: the remaining runner pushes from the private merge repository

Status: design, ready to build after GWP-12 (part 1, merged) and GWP-13 (part 2, recorded as a dependency). Part 3 of
3.

Originally read against the GWP-12 branch (`merge-repo.ts` as built there, commit 486cdfae) and the GWP-13 design.
Re-checked on 2026-12-02 against the working branch at `ce3d6ce4`, after GWP-12 landed (section 9 has the results).

## 1. The question

Part 1 adds one runner-private bare repository per clone (`<dataDir>/merge/<key>.git`, below "P"). Objects get into P
only by fetch: `index-pack` re-hashes everything that arrives, so in P every id means its real content. Part 1 moves
completion, sync-main and release land into P. Part 2 moves rebases and the review diff.

This part moves everything else that ends in a push to origin, together with the reads that decide what is pushed:

- release merge-back, the release tag, ship and docs-prep;
- the release PR head push;
- the submodule pin;
- the hygiene push and its rebase;
- the conflict fast-forward checks;
- the merged-branch delete.

A forged object in the shared clone's store, or an `objects/info/alternates` file there, must not let any of these send
forged content to origin. Local refs of the shared clone move only by compare-and-swap. Messages, results and the
"only tips the runner made or recorded" rule stay the same.

## 2. Findings

### 2.1 The push transport is not the hole; the computation before it is

- A push re-hashes on the receiving side. Origin's `index-pack` names every object by the hash of its content, and
  receive-pack's connectivity check then refuses a ref whose closure is missing. So a forged object can do one of two
  things in a push:
  - It sits under an id origin already has. Then it is never sent (negotiation excludes it).
  - It sits under a new id. Then it arrives under a different id and the push fails.
- GWP-13's experiment, case 1, shows the same mechanism for a fetch: "did not send all necessary objects".
- The danger is what the runner **computes** in the shared clone before it pushes. When a merge, rebase, cherry-pick or
  checkout reads a forged object and the runner then writes a commit, the result is a new, honestly hashed object that
  carries the injected content.

That matches part 1's finding. Moving the transport into P is still worth doing: one rule ("every push goes out from
P") is easy to audit with grep, and P is where the computation now runs anyway.

### 2.2 Every push in `apps/runner/src`, with what feeds it

| # | Site | Pushes | What builds the pushed commit today | D1 exposure |
|---|---|---|---|---|
| 1 | `release-publish.ts` mergeBack (via `pushFastForward`) | `<sha>:refs/heads/<wb>` | `git merge --no-ff` in an integration worktree of the shared clone | **merge reads forged objects** |
| 2 | `release-publish.ts` tag (`:217`) | `<tagSha>:refs/tags/<tag>` | `git tag -a` in the shared clone. The notes come from `git show <target>:CHANGELOG.md` there. `firstParentTarget`/`isAncestor`/`carriesRelease` run there too. | forged notes (forge release body); forged parents can move `target` |
| 3 | `release-ship.ts` pushCommit (`pushFastForward :351`) | release commit to `<wb>` | checkout of `tip` in an integration worktree, version and CHANGELOG **read from the checkout and rewritten**, `git commit` | **a forged version file or CHANGELOG blob ends up in the release commit with an honest hash**; a forged root tree adds files |
| 4 | `release-docs-prep.ts` commitPush | squash commit to the release branch | content steps in an integration worktree of the shared clone (files read and rewritten); squash `commit-tree` and carry-over `cherry-pick` in the shared clone | **same as 3**, plus the cherry-pick merge |
| 5 | `release-pr.ts:107` | the local working-branch head when origin lacks it | the user's or runner's commits (Rule A) | transport only |
| 6 | `submodule-pin.ts:212` | the pin commit | checkout of `startPoint`, `update-index`, `git commit` in an integration worktree | a forged root tree adds files |
| 7 | `devops/hygiene.ts:469` | the working-branch tip (Rule A) | **`git rebase <originSha>` in the user's checkout (`:554`)**, then a push with no review | **rebase reads forged objects** |
| 8 | `git/merged.ts:69` | `push --delete <card branch>` | none; the decision is `merge-base --is-ancestor` in the shared clone | a forged parent fakes "merged", so an unmerged remote branch is deleted |
| 9 | `devops/branch-cleanup.ts:270` | `push --delete --force-with-lease` | none (local merged checks) | delete decision only |
| 10 | `devops/saved-work.ts:155` | `push origin --delete` | none | delete only |
| 11 | `git/worktrees.ts:352` | `<start>:refs/heads/<base>` (new working branch) | none (origin's own sha) | none |
| 12 | `git/empty-repo.ts:133` | first commit of an empty origin (`commit-tree` of the empty tree) | none | none |
| 13 | `shifts/supervisor.ts:3728` (DevOps `aom git push --repo`) | the DevOps session's own branches and tags | the session's own commits (Rule A and the tag record check in `resolveBrokerPush`) | transport only |
| 14 | `git/completion.ts`, `git/sync-main.ts`, `release-publish.ts` landByMerge | already `pushFrom` (GWP-12) | done | done |
| 15 | `vaults/sync.ts:251` | vault notes repository | the runner's own vault clone (sessions cannot write it) | not a shared project clone |
| 16 | `repo/create.ts:266/389` | a new repository's first content | a fresh folder the runner filled from a template before any session ran | not a shared clone |

Notes:

- `submodule-fill.ts` and `release-prep-task.ts` do not push (`release-prep-task.ts` only keeps a work ref; its result
  goes out through #4).
- `architectPush` (`architect-git.ts:43`) always refuses.
- `forge/bitbucket.ts:208` is an API field name, not a push.
- Line numbers are from the original read. The builder re-greps (`grep -rn "'push'" apps/runner/src`) at build start,
  because GWP-13 lands first and may shift them.

### 2.3 Constraints from the existing tests (they must pass unchanged)

- `release-ship.test.ts:434`: the formatter's working directory must lie under `integrationDir`. So the ship worktree
  stays at `integrationDir/release-<repoId>`.
- `release-ship.test.ts:186-205`: after a refused push, `refs/guildwise/release/<v>` is in **the shared clone**. Retry
  resumes the same commit, and the ref is gone afterwards. `:301` sets that ref by hand after a successful ship and
  expects `alreadyDone`.
- `release-publish.test.ts:358`: the shared clone has exactly one worktree after publish. P's worktrees are not listed
  there, and merge-back no longer uses a worktree.
- `release-docs-prep.test.ts`: the kept refs under `refs/guildwise/docs-prep/<run>/…` are read in the shared clone.
- `hygiene.test.ts`: commands are only matched negatively (`not.toMatch(/push/)`).
- `pushable-tips.test.ts:461` hooks `merge` in `repo.clone` (the fast-forward pull). That stays in the shared clone.
- **`pushable-tips.test.ts:488`** hooks `rebase` with `cwd === repo.clone`. The hygiene rebase moves into a private
  worktree, so `cwd` changes. This is the only existing assertion that pins the removed mechanism (see 7.3).
- `conflict-ff.test.ts:311` reads the scratch worktree from the shared clone's `worktree list`. Scratch worktrees stay
  in the shared clone.

### 2.4 Docs-prep runs project code in a sandbox that can write the git dir of its worktree

`docsPrepSandboxSpec` grants read and write on `gitDirOf(worktree)`, which is the **common dir** of the repository the
worktree belongs to. If a content step simply ran in a worktree of P, a sandboxed build script could write P's object
store. That would reopen D1 inside P. A private worktree for docs-prep therefore needs the git dir bound **read-only**
(4.4).

## 3. Options

### 3.1 Commits that need files (ship, docs-prep content steps, submodule pin)

| Option | How | Verdict |
|---|---|---|
| **A. A worktree of P** (`git -C P worktree add --detach <dir> <sha>`), with the same code inside | The checkout comes only from P's objects. The worktree can sit at today's integration path. Same commands, same messages, same formatter call. | **Recommended.** GWP-13 needs the same helper. |
| B. A diff guard in P after building in the shared clone (changed paths ⊆ written files) | Cheap | Rejected. A forged version-file or CHANGELOG blob that the step **reads and rewrites** passes the guard (finding 2.2 #3). |
| C. Pure plumbing (`hash-object`, a temporary index, `commit-tree`) | No checkout | Fine for the pin, but the formatter and docs steps need real files. It would be two mechanisms. |
| D. A standalone throwaway repository fetched from P per step | Isolates the docs sandbox | Copies the whole history per step, which can be large. Option A plus a read-only git dir gives the same isolation more cheaply. |

### 3.2 Merges (merge-back, docs-prep carry-over, conflict-ff comparison)

Use part 1's `mergeTrees` + `commitMerge` (`merge-tree --write-tree`, `attr.tree=<ours>`). The cherry-pick gets
`--merge-base=<parent>` (git ≥ 2.40 is already required, see `cli.ts:607`). There is no worktree.

### 3.3 Hygiene rebase

Use GWP-13's pattern: run `git rebase` in a private worktree, then bring the result back with `checkout --detach <new>`
inside `moveBranchAt` (CAS). Plumbing alternatives would re-implement rebase (GWP-13, 3.1).

### 3.4 Scope

Move every push in the table, #1–#13, to P, including the ones the card does not name (#9–#13):

- Each of them is a few lines with `pushFrom`/`pushDeleteFrom`.
- The acceptance criterion says "no runner code path pushes to origin from the shared clone".

#15 and #16 do not push from a shared project clone. They are listed in the PR with that reason and stay as they are.

## 4. Design

### 4.1 Additions to `git/merge-repo.ts` (only plumbing; one ingest path)

State at review time (working branch `ce3d6ce4`): `merge-repo.ts` exports `withMergeRepo`, `gitIn`, `fetchOrigin`,
`originTipIn`, `hasCommitIn`, `isAncestorIn`, `revParseIn`, `ingest`, `mergeTrees`, `cleanMessage`, `commitMerge`,
`pushFrom`, `bringBack`, `casLocalRef`, `gitReader`, `cloneRootOf`, `setMergeRepoRoot`. `sweepIntegrationLeftovers`
lives in `git/integration.ts` (not in merge-repo.ts); import it from there. `withPrivateWorktree` does not exist yet,
and `ingest` still returns early on `hasCommitIn` (merge-repo.ts, `ingest`). GWP-13 is designed to add both and is now
a recorded dependency of this card, so the builder starts from GWP-13's version. At build start, check:

- `withPrivateWorktree` exists: reuse it and add only the `dir`/`sweep` options below if they are missing.
- It does not exist (GWP-13 changed course): add it here as specified below; GWP-13's code then reuses it.
- `ingest` still has the `hasCommitIn` early return: remove it (partial-ingest rule below).

```ts
/** A detached worktree of P at `sha`, at `dir` (default `<P>.wt/<nonce>`). With `sweep`, the shared clone's leftovers at
 *  that dir are removed first (sweepIntegrationLeftovers from integration.ts). Always removed afterwards
 *  (`worktree remove --force`, then `worktree prune`; fallback rm -rf + prune). Same result shape as
 *  withIntegrationWorktree. */
export function withPrivateWorktree<T>(mr: MergeRepo, o: { sha: string; dir?: string;
  sweep?: { root: string; tempBranch: string } }, fn: (wt: string) => Promise<T>):
  Promise<{ ok: true; value: T } | { ok: false; error: string }>;
```

- `worktree add` runs through `gitIn` (explicit `GIT_DIR`). Commands **inside** the worktree use plain `git(wt, …)` and
  never `GIT_DIR`.
- `P/worktrees/<name>` matches `ADMIN_SHAPE` (harden.ts), so `gitPointerProblem` accepts it.
- Error text: `could not create the integration worktree: <stderr>`, the same as today, so callers' messages do not
  change.

```ts
ingest(mr, sha, { what, recorded?, kind?: 'commit' | 'tag' })   // kind 'tag': check `rev-parse <ref>` === sha and `cat-file -t` === tag
commitIn(mr, { tree, parents: string[], messages: string[], clean?: boolean, signOff?, env, authorDate?: string }) // commitMerge delegates
mergeTrees(mr, ours, theirs, { mergeBase?: string })            // adds --merge-base=<b>
pushDeleteFrom(mr, branch, auth?, lease?: string)               // push [--force-with-lease=refs/heads/<b>:<sha>] origin --delete -- <b>
casCreateRef(clone, ref, sha, why)                              // update-ref -m … <ref> <sha> <zero-oid> (create only)
```

- `commitIn` applies the clone's local signing settings (`signingArgs`, as `commitMerge` does). It runs `cleanMessage`
  only when `clean` is set: `git merge -m` and `git commit -m` clean, `commit-tree` does not.
- **Partial-ingest rule (GWP-13 finding 2.2):** never decide that a shared-clone sha is present from `hasCommitIn`
  alone. `ingest` must always run the fetch; git's quickfetch makes a complete closure cheap. If GWP-13 already changed
  `ingest`, nothing is left to do. Otherwise remove the `hasCommitIn` early return in `ingest`.
- A tag `ingest` uses the same fetch (`+<tagSha>:refs/guildwise/ingest/<sha>`). Today's `ingest` checks
  `rev-parse <ref>^{commit}`; for `kind: 'tag'` check the ref itself and its type instead.
- `pushFastForwardFrom(mr, sha, branch, a, app)` replaces `pushFastForward` (release-ship.ts). It keeps the same error
  mapping (protected: `<b> is protected and refused the push: …`, otherwise `pushing <b> failed: …`, plus `report`).
  Delete the shared-clone version so that no caller is left.

### 4.2 Release publish (`release-publish.ts`)

Open P **once** in `publishLocked`, after `resolveReleaseBase` (`withMergeRepo(repoPath, mr => …)`; the repo lock is
already held, so it is re-entrant), and pass `mr` to `landByMerge` (drop its own `withMergeRepo`). Keep the
shared-clone fetches: they are bookkeeping for `refs/remotes`.

**Origin tip and the release commit:**

- `fetchOrigin(mr, [base, wb])`. `baseRef = originTipIn(mr, base, a)`, with the same text when it is missing.
- **R:** `ingest(mr, R, { what: 'the release commit' })` when it is not on origin. On failure, return today's "not in
  this clone … Ship the release again." text.
- `isAncestor`, `firstParentTarget` and `carriesRelease` run in P (give them a `run: (args) => Promise<GitResult>`
  parameter, or a `gitIn` twin). `landByPr`'s `refetch` uses `fetchOrigin` plus `originTipIn`.

**Tag:**

- `decideTag` still gets `remote` from ls-remote and `local` from the shared clone. That is a refusal-only read, and the
  test texts stay the same.
- *create*:
  - `gitIn(mr, [...tagSigningArgs, 'tag', '-a', tag, '-m', title, target], { env: commitEnv })`.
  - `tagSigningArgs` reads the clone's local `tag.gpgSign`, `user.signingKey` and `gpg.*`, like `signingArgs`.
  - Then `bringBack(mr, tagSha)` and `casCreateRef(repoPath, refs/tags/<tag>, tagSha, 'release tag')`.
- *push* (a local tag exists, origin has none): `ingest(mr, localTagSha, { kind: 'tag', what: 'the local tag' })`.
  Then check in P that it peels to `target`, or return the same "does not point at" refusal.
- Then, as today, `recordTip(… 'tag')`, followed by `pushFrom(mr, tagSha, refs/tags/<tag>)` with the same error text and
  `withPushReport`.
- **Notes:** `gitIn(mr, ['show', `${target}:CHANGELOG.md`])`.

**mergeBack:**

1. Run `fetchOrigin(mr, [wb])`. Get `tip` from `originTipIn(mr, wb)`. If it fails, use "could not fetch wb: <P fetch
   stderr>", or the "does not exist on origin" text.
2. Run `already` and `fast-forward` with `isAncestorIn`. A fast-forward runs `pushFastForwardFrom(mr, target, wb)`.
3. Merge:
   - `signedOff` comes from the payload, or from `detectSignOff(gitReader(mr, tip))` (as landByMerge does).
   - `mergeTrees(mr, tip, target)`. Ours is `tip`, the side today's worktree checked out.
   - A conflict gives the same text with the files. An error gives `merging <base> back into <wb> failed: <message>`.
   - `commitIn(mr, { tree, parents: [tip, target], messages: [`Merge ${base} into ${wb} after release ${version}`], clean: true, signOff })`.
   - Then `pushFastForwardFrom`.
4. Local branch: read `expectedOld = revParse(repoPath, refs/heads/<wb>)` **before** the push. After a successful push,
   run `bringBack` and `casLocalRef(mr, wb, sha, expectedOld, 'release merge-back')`. A refusal is ignored, the same
   best-effort as `advanceLocalBranch` today.
5. Call `sweepIntegrationLeftovers` (integration.ts) once for `merge-back-<repoId>`.

### 4.3 Ship (`release-ship.ts`)

`withMergeRepo` in `shipLocked`:

1. **Prepare:**
   - Keep the shared fetches. Run `fetchOrigin(mr, [wb, 'refs/tags/*:refs/tags/*'])`. `componentFactsAt` needs the tags
     in P.
   - `tip = originTipIn(mr, wb)`.
   - The already-released check (`show tip:CHANGELOG.md`, the two `log` greps) runs in P.
   - The tag-exists check stays as it is (ls-remote plus the shared local ref: refusal only).
2. **Kept commit** (Rule C, as docs-prep already does):
   - The kept ref `refs/guildwise/release/<v>` is written in P and in the shared clone. The shared one is written after
     `bringBack`, with `recordTip(repoPath, kept, sha, 'release')`.
   - Resume: `keptSha` is read from the shared clone and must equal `latestTip(repoPath, kept)`. Then
     `ingest(mr, keptSha, { recorded })`, and the parent check and sign-off read run in P.
   - An unrecorded kept ref is dropped and the commit is made again, with the notice
     `the kept release commit was not recorded by this runner: the release commit was made again`. This only happens in
     the upgrade window or after tampering.
3. **Commit:**
   - `withPrivateWorktree(mr, { sha: tip, dir: join(integrationDir, `release-${repoId}`), sweep: { root, tempBranch } }, wt => commitRelease(...))`.
   - `commitRelease` is unchanged. Its `update-ref kept` now lands in P, because the worktree belongs to P. The formatter
     still resolves from `input.repoPath`, so test `:434` holds.
4. **Push** (`pushCommit`):
   - `pushFastForwardFrom(mr, …)`.
   - On success, delete the kept ref in P and in the clone, and `dropTip`.
   - The local branch moves by `casLocalRef` with `expectedOld` read before the push (best effort).
   - `section` comes from `gitIn show`.

`deleteKeptReleaseRef` also deletes P's kept ref and drops the record. It still answers from the shared clone's ref.

### 4.4 Docs-prep (`release-docs-prep.ts`, `release-docs-prep-exec.ts`, `runs/sandbox.ts`, `release-docs-prep-videos.ts`)

- **prelude:** keep the shared fetch (its error texts and the "missing" detection). Add `fetchOrigin(mr, [b])` and
  `tip = originTipIn(mr, b)`.
- **analyse:** stays in the shared clone. It is read-only and produces only the summary. This is a residual (section
  6), raised as a follow-up.
- **Content steps** (`contentStep`, `runUnlocked`):
  - `start` is the kept work (`keptRef` checks the record, then it is ingested with `recorded`), or `summary.headSha` or
    `tip` (both from origin; ingest them if they are missing).
  - The worktree is `withPrivateWorktree(mr, { sha: start, dir: <today's integration dir>, sweep })`. In `runUnlocked`,
    run `worktree add`/`remove` through P under the lock, as today.
  - **Sandbox:** add `gitDirsReadOnly?: string[]` to `SandboxSpec` (bwrap `--ro-bind`). In `docsPrepSandboxSpec`, when
    `gitDirOf(worktree)` lies under `<runnerRoot>/merge`, pass it as read-only and never read-write. Test this in
    `runs-sandbox-docs-prep.test.ts` style (a new case; existing cases unchanged).
  - `keepWork` is unchanged: it commits in the worktree, so the commit lands in P. Then `keep()`:
    - `update-ref` in P;
    - `bringBack`;
    - `update-ref` in the shared clone;
    - `recordTip`.
  - Videos: the three reads `git(repoPath, diff|log|ls-tree)` read the worktree (`ctx.worktree`) instead. It has the
    same history, from P.
- **commitPrepare** runs in P:
  - `analysed`/`work` are ingested (work with `recorded`). `treeOf` and `releasedSince` use `gitIn`. `detectSignOff` is
    unchanged (it reads files of the clone, not objects).
  - Squash: `commitIn(mr, { tree: work^{tree}, parents: [analysed], messages: [message], clean: false })`. That is the
    same raw message `commit-tree -m` gets today.
  - Carry-over when `analysed !== tip`:
    - Run `mergeTrees(mr, tip, squash, { mergeBase: analysed })` (cherry-pick semantics; `attr.tree=tip` like a checkout
      of tip).
    - A conflict gives `the release branch moved and the prepared files conflict: run prep again`.
    - A clean merge whose tree equals `tip^{tree}` gives "no changes" (today's empty cherry-pick).
    - Otherwise `commitIn(tree, [tip], raw message of squash, authorDate = squash's author date)`. Cherry-pick keeps the
      author and date; the committer comes from `commitEnv`.
  - Keep `.../commit` in P and in the shared clone (bringBack, update-ref, recordTip).
- **commitPush:**
  - `sha` comes from `keptRef` (recorded), then `ingest` with `recorded`.
  - Then `fetchOrigin(mr, [b])` and `originTipIn`. `merge-base --is-ancestor`, `releasedSince` and the parent check run
    in P.
  - `pushFastForwardFrom`. Then `cleanup` in P and in the clone, and `casLocalRef` best effort.

### 4.5 Release PR (`release-pr.ts`)

When origin lacks the head:

- `ruleA(repoPath, head, localHead, null)` as today.
- Then `withMergeRepo`: `ingest(mr, localHead, { what: head })`, followed by `pushFrom(mr, localHead, refs/heads/<head>)`
  with the same error text.
- `rev-list --count` stays in the shared clone. It is a read that decides "nothing to do"; a residual, 6.
- Builder: confirm that `PrCreator` (`gh pr create --head`, forge API) never pushes.

### 4.6 Submodule pin (`submodule-pin.ts`)

`attemptBump`:

1. Keep the shared fetch (it keeps the error text). Run `withMergeRepo` → `fetchOrigin(mr, [branch])` →
   `startPoint = originTipIn(mr, branch)`.
2. Swap `withIntegrationWorktree` for `withPrivateWorktree(mr, { sha: startPoint, dir: <same pin dir>, sweep })`.
   The body is unchanged (`readSubmodules(wt)`, `ls-tree`, `update-index --cacheinfo`, `commit --no-verify`).
3. The push becomes `pushFrom(mr, newHead, refs/heads/<branch>, a)`, keeping the lost-race (`'moved'`), protected and
   report handling.
4. Afterwards: `bringBack` plus `casLocalRef` with `expectedOld` read before the push (best effort), instead of
   `advanceLocalBranch`.

### 4.7 Branch checks (`merged.ts`, `pushable-tips.ts`)

`checkBranchMerged`:

- Keep the shared fetches. In `withMergeRepo`:
  - `fetchOrigin(mr, [wb])`, and best effort `fetchOrigin(mr, [branchName])`.
  - `target = originTipIn(mr, wb)`. Without a remote, or when origin lacks it: the local `wb` sha, ingested.
  - `head`: the local branch sha (ingested, unrecorded; this is a decision, and a forgery fails the ingest), otherwise
    `originTipIn(mr, branchName)`.
  - `isAncestorIn(mr, head, target)`, with the same texts.
- Deleting the local branch is unchanged. The remote delete uses `pushDeleteFrom(mr, branchName, a)`.

`ruleA` gets an optional last parameter `ancestry?: (a: string, b: string) => Promise<boolean>`, defaulting to today's
shared-clone check:

- Callers that push from P pass `(a, b) => isAncestorIn(mr, a, b)`: hygiene, release-pr, conflict-ff working.
- In P, a sha that is not present is "not an ancestor". That is correct because P holds origin's full closure after
  `fetchOrigin`.
- `localTips`/`CloneTips` stay as they are. They are **ref snapshots** of the shared clone (the record rule's input),
  not object reads, and P has no local branches. The PR explains this, because requirement 4 names them.

### 4.8 Hygiene (`devops/hygiene.ts`, `branch-cleanup.ts`, `saved-work.ts`)

- Open P with `withMergeRepo(spec.localPath)` around the remote phase. The repo lock is re-entrant (repo-lock.ts:18).
  If `hygieneRepo` does not hold it, `withMergeRepo` takes it, and the builder checks that no caller holds another
  clone's lock in the other order.
- After `originTip`, run `fetchOrigin(mr, [wb], net)`. Then `hasCommitIn(mr, originSha)`, with the same "not in this
  clone after the fetch" text.
- **pushTip(t):**
  - `ruleA(…, ancestryInP)`.
  - `ingest(mr, t, { what: wb })`. On a refusal, `notPushed(`${wb} (${t10}) could not be read into the runner's private repository: ${reason}`, t)`.
  - The push goes out from P with the app auth: `gitIn(mr, [...net.args, 'push', 'origin', `${t}:${ref}`], { env })`.
  - Log `git -C <localPath> push origin <t>:<ref> (sent from the runner's private repository)` in `repo.commands`.
  - `markTipPushed` as today.
- **Diverged rebase (`:546-571`)** follows GWP-13 4.2 (reuse whatever helper GWP-13 landed for its rebases):
  - Ingest `tip`.
  - `withPrivateWorktree(mr, { sha: tip })` runs `rebase <originSha>` with `committerEnv(identity)` (today's `rewrite`
    env). Log the same command line.
  - On failure, read the files and the message there and `rebase --abort`. Map it to today's
    `conflict … could not be combined: <first line>` / `auth_failed` result and `done({ head: tip, originHead })`.
  - On success: `bringBack(newSha)`, then
    `moveBranchAt(localPath, wb, tip, 'hygiene: rebase onto origin', () => git(localPath, ['checkout', '--detach', newSha]))`.
    The tree is clean here: hygiene rebases only when `dirty.length === 0`.
  - A failed CAS keeps today's `was not updated: <reason>` error.
  - Then `recordTip … 'rebased'` and `pushTip`.
- The fast-forward pulls (`merge --ff-only <originSha>`, `casUpdateRef`) make no new content and push nothing. They stay
  as they are.
- `branch-cleanup.ts` uses `pushDeleteFrom(mr, ob, auth, originSha)`, keeping the lease. `saved-work.ts` uses
  `pushDeleteFrom(mr, name, auth)`. The log lines stay the same.

### 4.9 Conflict fast-forward (`devops/conflict-ff.ts`)

The checks run in P; the move stays a CAS in the shared clone. After the existing record and trust checks:

- `withMergeRepo(t.repoPath)`: ingest `head`, `tip` (the quarantined candidate, unrecorded) and `record.originHead`
  (working).
- The working target's Rule A uses `ancestryInP`.
- `isAncestorIn(head, tip)`. The parents come from `gitIn rev-list --parents -n 1 tip`.
- `gitMerge` → `mergeTrees(mr, head, originHead)`. It gives the tree plus the conflicted names, with `attr.tree=head`.
  The "only conflicted paths differ" diff runs in P.
- The texts are unchanged. A forged base can no longer hide extra paths from this check, and hygiene pushes a working
  branch without review.
- `moveBranchAt` (`merge --ff-only tip`) and `casUpdateRef` stay as they are: they are already CAS, and the objects are
  in the clone.

### 4.10 Small moves

- `worktrees.ts:352` (new working branch): `fetchOrigin(mr, [def])`, `pushFrom(mr, start, refs/heads/<base>)`.
- `empty-repo.ts`: run `commit-tree` of the empty tree in P, then `pushFrom`. If the clone needs the commit, run
  `bringBack` and `casCreateRef`.
- DevOps broker (`supervisor.ts:3728`, `devops-git.ts`):
  - `resolveBrokerPush` resolves **every** source to a sha in `dir`. Protected branches and tags are already resolved.
    For the others, run `rev-parse refs/heads/<src>^{commit}`; a delete stays as it is.
  - Then `withMergeRepo(dir)`: ingest each sha (protected and tag: `recorded`), and push `<sha>:<dst>` from P with the
    same auth.
  - The message and redaction are unchanged.

### 4.11 Data model and API

There are no schema, payload or result changes. New on disk:

- private worktrees under the integration dir and under `<dataDir>/merge/<key>.wt/`;
- refs in P: `refs/guildwise/release/*` and `refs/guildwise/docs-prep/*`.

New record: the ship kept ref (`recordTip … 'release'`). Add `'release'` to `TipHow` if it is a closed union.

## 5. Acceptance criteria to design

| Criterion | Design | Test (7) |
|---|---|---|
| A forged object under origin's id through merge-back, ship, docs-prep, submodule-pin, hygiene and conflict-ff: origin never gets it | Every computation reads P (4.2–4.9); checkouts come from P worktrees; merges use `mergeTrees` in P; pushes go out from P | 7.1 |
| `objects/info/alternates` in the shared clone has no effect | Objects reach P only by `ingest`/`fetchOrigin`; P's own guards (part 1) | 7.2 |
| No push from the shared clone; the PR lists each site | Table 2.2 #1–#13 moved, #15–#16 listed with reasons; grep audit 7.4 | 7.4 |
| Local refs of the shared clone move only by CAS | `casLocalRef`, `casCreateRef`, `moveBranchAt`, `casUpdateRef`; `advanceLocalBranch` has no caller left (delete it) | 7.3 |
| Existing release, submodule-pin, hygiene and conflict-ff tests pass unchanged | Constraints in 2.3; one re-pin (7.3) | full suite |
| The reviewer's risk analysis covers each move | Section 6 lists each operation | reviewer |

## 6. Risks and residuals

| Risk | Mitigation |
|---|---|
| Merge-back, carry-over and conflict-ff texts for **errors** (not conflicts) now quote `merge-tree` instead of `git merge`/`cherry-pick` | Conflict and success texts are unchanged; GWP-12 accepted the same |
| `merge.log` or other repo-local merge config of the clone no longer applies | Same as GWP-12 (a security gain); signing settings are passed through explicitly |
| A docs-prep sandbox could write P through a writable git dir | `gitDirsReadOnly` for P worktrees (4.4) and a test |
| Ship, docs-prep and pin checkouts move from the shared store to P: the first use per clone fetches history into P | One time; later fetches are incremental. Part 1 accepted the disk cost |
| `ruleA` in P: a missing sha means "not an ancestor" | Correct when P holds origin's closure after `fetchOrigin`; S11 drop semantics are unchanged for honest records |
| The ship kept ref now needs a record | Only an upgrade-window ref is affected: it is made again, with a notice |
| `hasCommitIn` short-cuts after a partial ingest | The 4.1 rule: always fetch |
| Lock order: hygiene and the broker now take the repo lock | Re-entrant per clone; the builder checks callers |
| GWP-13 and this card both touch `merge-repo.ts` | GWP-13 is a recorded dependency: this card builds on GWP-13's merged version |
| **Residuals (reads that decide, not pushes):** docs-prep `analyse` summary; `release-pr` "nothing to do" count; the shared local tag passed to `decideTag`; content a docs step or prep task *derives* from what it reads | No forged object reaches origin through them: anything new is created in P from P's objects. Suggest a follow-up to run `analyse` in P |

Reviewer checklist per moved operation:

- mergeBack: already, fast-forward, merge, conflict.
- Tag: create, push, report.
- Ship: fresh, resume, alreadyDone.
- Docs-prep: content step, unlocked step, prepare, carry-over, push.
- Release PR head push.
- Submodule pin: unchanged, bump, lost race.
- Merged-branch delete.
- Hygiene: push, rebase, deletes.
- Conflict-ff: card and working targets.
- Working-branch creation, empty repo, DevOps broker.

## 7. Tests (unit; `cd apps/runner && npx vitest run <files>`, then the full runner suite; `gate.sh` is for the testers)

Use a forge helper (reuse part 1's or GWP-13's if one landed):

- It overwrites a **loose** object in the shared clone (`chmod u+w`, a zlib of `<type> <len>\0<content>`).
- Create the object from the shared clone and push it, so it exists loose.
- Every test first asserts that the forgery took effect (`git -C clone cat-file -p <id>` shows it).
- The builder confirms that each case fails on the old code.

### 7.1 Forged object, new file `test/private-pushes.test.ts`

For each operation below, origin's result has no `INJECTED`/`evil.txt` (`git --git-dir origin grep`/`ls-tree`):

- **merge-back:** origin's `wb` moved after the release, so it is a real merge. Forge origin's `wb` root tree with an
  extra `evil.txt`.
- **ship:** forge the version-file blob of `tip` with an `INJECTED` line.
- **docs-prep:** forge `CHANGELOG.md` on the release branch. Run a content step that rewrites it (the changelog step,
  or a fake spec) and then commit/push.
- **pin:** forge D's root tree.
- **hygiene:** a diverged trusted local commit plus a forged origin blob in a file both touch (rebase). Also a plain
  push.
- **conflict-ff:** forge origin's base blob so the shared-clone merge would hide an extra path. The move is refused
  with "also changes files that were not in conflict".
- **merged.ts:** forge the working-branch tip commit to list the unmerged card head as a parent. The branch is not
  deleted, locally or on origin.

### 7.2 Alternates

- Move one of origin's objects out of the shared store into a dir listed in the shared `objects/info/alternates`, with
  forged content there.
- Run each operation of 7.1. The results equal a control run without alternates.
- `<P>/objects/info/alternates` does not exist.

### 7.3 CAS

- With `setGitAfterHook` after the private `push` (cwd = P), move the shared local `wb` for merge-back, ship and pin.
  The result is still ok, the local ref keeps the moved value, and exactly one push ran.
- Tag: when the shared clone already has a different `refs/tags/<tag>` before the bring-back, `casCreateRef` refuses
  and the tag is not overwritten.
- **Re-pin (the only change to an existing test, tell the reviewer):** in `pushable-tips.test.ts:488`, drop the
  `cwd !== repo.clone` condition. The hook then fires on the private `rebase`, the sneaked commit lands in the shared
  clone before the CAS, and every assertion stays as it is.

### 7.4 Push audit

- Add a test that greps `apps/runner/src` for `'push'` in git argv arrays.
- It fails when a call site other than `merge-repo.ts` (`pushFrom`, `pushDeleteFrom`), `vaults/sync.ts` or
  `repo/create.ts` passes `'push'` to `git(…)`.
- This keeps "no push from the shared clone" true later.

### 7.5 Unit cases

- The `withPrivateWorktree` cleanup on throw (skip if GWP-13 already tests it).
- `ingest` of a tag.
- `mergeTrees` with `mergeBase` against `git cherry-pick` parity: same tree, author and message.
- The `gitDirsReadOnly` bwrap arguments.

### Unchanged

`release-*.test.ts`, `submodule-pin.test.ts`, `worktree-submodules.test.ts`, `deploy-submodules.test.ts`,
`hygiene.test.ts`, `conflict-ff.test.ts`, `branch-merged.test.ts`, `pushable-tips.test.ts` (except the re-pin), the
completion and sync-main suites.

## 8. Files

| File | Change |
|---|---|
| `git/merge-repo.ts` | 4.1 additions |
| `git/release-publish.ts` | 4.2 |
| `git/release-ship.ts` | 4.3; `pushFastForward` → `pushFastForwardFrom` (in merge-repo.ts or here, taking `mr`) |
| `git/release-docs-prep.ts`, `release-docs-prep-videos.ts`, `release-docs-prep-exec.ts`, `runs/sandbox.ts` | 4.4 |
| `git/release-pr.ts` | 4.5 |
| `git/submodule-pin.ts` | 4.6 |
| `git/merged.ts`, `git/pushable-tips.ts` | 4.7 |
| `devops/hygiene.ts`, `devops/branch-cleanup.ts`, `devops/saved-work.ts` | 4.8 |
| `devops/conflict-ff.ts` | 4.9 |
| `git/worktrees.ts`, `git/empty-repo.ts`, `devops/devops-git.ts`, `shifts/supervisor.ts` (broker only) | 4.10 |
| `git/git.ts` | delete `advanceLocalBranch` once it has no caller |
| `docs/RUNNER.md` | one paragraph: every runner push goes out from the private repository; the list of push sites |
| tests | 7 |

Size: large (about 600–900 changed lines across about 15 modules). Builders may split the work into commits per
section; it is one PR.

## 9. Assumptions, checked against the landed code (2026-12-02, working branch `ce3d6ce4`)

1. **Holds.** GWP-12's `merge-repo.ts` exports `withMergeRepo`, `gitIn`, `fetchOrigin`, `originTipIn`, `hasCommitIn`,
   `isAncestorIn`, `revParseIn`, `ingest`, `mergeTrees`, `commitMerge`, `pushFrom`, `bringBack`, `casLocalRef`,
   `gitReader` and `setMergeRepoRoot`. The test setup calls `setMergeRepoRoot` in `test/setup-git.ts`, and the runner
   calls it in `runner.ts`. One name mapping: `sweepIntegrationLeftovers` lives in `git/integration.ts`, not in
   merge-repo.ts. Callers import it from there. No caller design changes.
2. **Did not hold; revised.** GWP-13 has not landed (it is in build). `withPrivateWorktree` does not exist, and
   `ingest` still returns early on `hasCommitIn`. GWP-13 was not a recorded dependency either. Change: GWP-13 is now a
   recorded dependency of this card, so this card builds on GWP-13's merged `merge-repo.ts`. That keeps one owner for
   the shared helper and avoids two branches each adding `withPrivateWorktree`. At build start the builder runs the
   checks in 4.1: reuse what GWP-13 landed, add only the missing `dir`/`sweep` options, and remove the `hasCommitIn`
   early return in `ingest` if it is still there. The fallback (this card adds the helper as specified in 4.1) applies
   only if GWP-13 drops it.
3. **Holds.** `withRepoLock` (repo-lock.ts) is re-entrant per clone through `AsyncLocalStorage`: a chain that already
   holds the clone's lock runs straight away. So `withMergeRepo` nested inside publish, ship, pin and docs-prep does not
   deadlock.
4. **Holds.** In `release-publish.ts`, `mergeBack` still merges in an integration worktree and pushes with
   `pushFastForward`, and it calls `advanceLocalBranch`. The tag is still created with `git tag -a` in the shared clone,
   the notes come from `git show <target>:CHANGELOG.md` there, and `firstParentTarget`, `carriesRelease` and
   `isAncestor` run in the shared clone. Only `landByMerge` uses `withMergeRepo`. This card owns everything else in 4.2.
