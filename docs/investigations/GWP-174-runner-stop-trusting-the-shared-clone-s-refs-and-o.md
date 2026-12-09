# Runner: stop trusting the shared clone's refs and objects (GWP-80 / GWP-108 leftovers)

Backlog item e2fa0cbf-0cf4-495c-a464-d12ed200e088.

## Question

Agent sessions can write the shared clone's `refs/`, `logs/` (reflogs), `objects/` and `config`. After GWP-80 and
GWP-108, which runner decisions still read refs, reflogs or objects there, and how does each move to a trusted source
(origin ls-remote, the origin-seen registry, the private merge repository after `ingest`), failing closed?

All findings below are against `f419bea3` (development). Line numbers are approximate.

## Findings

### R1: status of every listed path

GWP-108 landed more than its own design said. Most R1 paths are already trusted; two are not.

| R1 path | Where now | Result |
|---|---|---|
| a. `startBaseSha` fallback | `shifts/supervisor.ts` ~3902 | **Already trusted after GWP-108, left as is.** One `ls-remote --symref` from the private repo (`originRefsIn`), presence via `hasCommitIn`/`ingest`, no `refs/remotes` fallback; a failed read sets `originReadError`/`originHeadWhy`. |
| a. `recordBaseTips` (start) | supervisor ~3997 | **Already trusted, left as is.** With a remote: `s.baseSha` (when `baseFromOrigin`) and `s.originStartTips`. Mid-shift: `originTipsSeen(..., sinceMs)`. No remote: `refs/heads/<b>` (not `refs/remotes`, unchanged on purpose, see R6). |
| supervisor ~2082 `for-each-ref refs/heads refs/remotes` | `BaseBranchMissingError` handler | Informational only (the `emptyRepository` hint for an error), no decision. Left as is. |
| b. `computeCardDiff` / diffstat base (`baseRef`) | `git/card-diff.ts`, `git/diffstat.ts` | **Already trusted, left as is.** `resolveReviewRefsIn` + `ingestForDiff` in the private repo. `baseRef()` was deleted. |
| b. rebase target (`baseTarget`) | `git/rebase.ts` `rebaseInPrivate` | **Already trusted, left as is.** Rule B sha from `originRefsIn` in the private repo; no remote: `trustedLocalBase`. `baseTarget()` was deleted. |
| b. `netChangedFromBase` | `shifts/guard.ts` ~251 | **Already trusted with a remote** (origin's start sha, `mergeBase`/`blobAt` via `TrustedHistory`). **Changed for no-remote clones** (R6). |
| c. hygiene `rewrittenRemote` | `devops/hygiene.ts` ~179 | **Already trusted, left as is.** Earlier tips from `originTipsSeen`; ancestry via `withTrustedHistory`. |
| c. hygiene `hasRemoteRef` | removed | **Already trusted, left as is.** `branch_missing` now comes from origin's ls-remote answer (~516). Other ancestry checks go through `isAncestor` → `withTrustedHistory` (~158). |
| d. `git/sync-branch.ts:157` | `syncWorkingBranchUnlocked` | **Changes.** Reads `refs/remotes/origin/<wb>` and counts ahead/behind in the shared store. |
| d. `RunManager.rebaseCardBranch` | `runs/manager.ts` ~531 | **Already trusted, left as is** (it calls `rebaseOntoBase`). The `refs/remotes` read the card meant is **`resolveCommit` (~585)**, which picks a run's source commit: `refs/heads/<b>`, then `refs/remotes/origin/<b>`, then the bare name. **Changes.** |

The other clone-ref readers the planner listed (`git/empty-repo.ts:83`, `git/worktrees.ts:512`, `git/merged.ts:107`,
`vaults/sync.ts`, `delivery/commit-probe.ts:85`, `git/ci-sources.ts:61`) are informational, setup-time, vault-only or
write-only, as GWP-108 §6 lists. They stay out of scope. `merged.ts:107` only deletes the tracking ref after the
runner's own delete push.

**Planner question, `worktrees.ts:367`:** it is not a trust input. The push leaves from the private repo through
`pushFrom`, which already notes the tip in origin-seen (`merge-repo.ts` ~650, `'push'`). The `update-ref` that follows
only keeps the clone's tracking ref current for display, and nothing trusted reads that ref.

### R2: guard object reads still in the shared store

These functions in `shifts/guard.ts` still run git in the worktree, so they use the shared object store:

- `mergeExemptions` (~362): `merge-base --is-ancestor sha tip`, `rev-list --merges --parents start..HEAD --not baseTips`,
  `diff --name-only`, `merge-base`.
- `changedPaths` (~471): `diff --name-only start..HEAD`, then `mergeExemptions` and `placeholderPathsBetween`
  (`ls-tree`, which already accepts a `run`).
- `ownCommitPaths` (~586): `merge-base --is-ancestor sha HEAD`, `diff c^1 c`, `rev-list --no-merges start..HEAD`.
- `headLeftShiftHistory` (~670) and the same predicate inline in `discardOutOfScope` (~626).
- `existedAtStart` and `restorePaths`: `cat-file -e from:path`.

**Real attack (fetched objects are usually loose, because `fetch.unpackLimit` is 100):** a tester (or writer) commits
an out-of-scope edit in commit X, merges X into the card branch, then rewrites the loose object of a recorded base tip T
so that it lists X as a parent. `merge-base --is-ancestor X T` now succeeds in the clone, `isBase(X)` is true, and the
out-of-scope paths become "base content", so they are exempt from the write scope and the guard passes. In the private
repository T is either already there with its real parents (fetched from origin), or `ingest` refuses the forged copy,
because `index-pack` hashes it again and the wanted sha is then missing. Either way X is not base content.

### R3: `otherBranchViolation`

In `judgeMoves`, a protected branch that is not in a sibling worktree is excused (WARN only) when
`readOnlyRole(input) || cardHasOwnWork(...)`. Provenance is never asked, so a builder with its own card commits can
also commit on `main` from its worktree and get only a warning.

### R4: the origin-seen gap

Only ls-remote answers in `merge-repo.ts` (`originRefsIn`, `originTipStrictIn`, `originTipInOrWhy`,
`originBaseAndHeadIn`), hygiene's ls-remote and pushes feed `origin-seen.ts`. Two runner flows create or move a
protected local branch to origin's tip **without** noting it:

1. `ensureLocalBranch` (`git/local-branch.ts`) reads origin with `originTip` in the **shared clone** (no note), then
   creates the branch. It runs from `syncWorkingBranch` (the `createdHere` path, which comes **before** the busy check,
   so it runs during a shift), from `ensureWorktree`/`ensureReadOnlyCheckout` of another card's shift start, from
   finalize (`completion.ts:531`) and from clone setup.
2. `syncWorkingBranchUnlocked` fast-forwards to the clone's `refs/remotes/origin/<wb>`. In production this is deferred
   as `busy` while a shift runs in the clone, but tests and any caller without `busyWorktrees` reach it.

The guard then sees a protected branch moved to a tip that is not in `originTips`: it is not a sync, and with no card
commits it is refused as `commits_on_other_branch`.

**Option A, build `runnerFetch --porcelain`:** rejected. A fetch in the shared clone uses the clone's
session-writable config: `remote.origin.fetch` refspecs can map another origin ref (for example a pushed card branch)
onto `refs/remotes/origin/main`, and `url.*.insteadOf` can redirect it. The porcelain line would then file a wrong
branch→sha pair in origin-seen. It would also touch more than ten fetch sites.

**Option B (recommended): note the tip from a private-repo ls-remote** at the two places that move the branch. This is
one ls-remote by explicit `refs/heads/<b>`, and `originTipStrictIn` already notes the answer. `ensureLocalBranch`
already makes that ls-remote, so the call only moves to the private repo. The sync adds one ls-remote per run (about
every 10 minutes per repository, plus owner triggers), which is acceptable here; this card does not forbid network
calls.

### R5: `cardHasOwnWork`

`h.only(card, [from, tip], 1)` silently **drops** an exclusion it cannot ingest. If `tip` (the moved protected branch)
is a forged or unreadable object, it is dropped, card commits that are really on `tip` count as "own work", and the
move takes the warn-only excuse.

### R6: `netChangedFromBase` without a remote

`runGuard` passes `sha: input.baseFromOrigin ? input.baseSha : undefined`. Without a remote `baseFromOrigin` is never
set, so every e2e path counts, including one restored to its base content.

### Residual risks found on the way (not in this card; mention them in the PR)

- A session can move a protected branch without a HEAD reflog entry (`git commit-tree` + `update-ref`). R3's "made in
  this worktree" check relies on the HEAD reflog, as `madeByThisShift` already does.
- `originTipsFor` accepts every seen tip of any branch, including other cards' pushed branches. Moving local `main` to
  another card's pushed tip counts as a sync. Rule A still refuses to push it.
- The private repo's origin URL is copied from the shared clone with `git remote get-url`, which follows
  `url.*.insteadOf`. This is a D1-wide question.
- `restorePaths` decides with trusted reads after this card, but `git checkout from -- p` still writes blobs from the
  shared store.

## Design

### 1. `git/trusted-history.ts`: small additions to `TrustedHistory`

```ts
export interface TrustedHistory {
  // existing: repo, only, isAncestor, mergeBase, blobAt, dropped
  /** `strictNot`: an exclusion that cannot be read throws instead of being dropped (R5). `noMerges`: rev-list --no-merges. */
  only(tip: string, not: readonly string[], max?: number, o?: { strictNot?: boolean; noMerges?: boolean }): Promise<string[]>;
  /** Whether `sha` is (or can be ingested as) a commit here. Never throws. */
  has(sha: string): Promise<boolean>;
  /** Merge commits reachable from `tip` and from none of `not`, each with its parents (rev-list --merges --parents).
   *  `strict` exclusions must be readable (throw), the others are dropped when unreadable. */
  merges(tip: string, not: readonly string[], strict?: readonly string[]): Promise<Array<{ sha: string; parents: string[] }>>;
  /** `diff --name-only a b` here (both made available first). */
  diffNames(a: string, b: string): Promise<Set<string>>;
  /** The parents of a commit. */
  parents(sha: string): Promise<string[]>;
  /** A read-only git command run here, for helpers that take a `run` (placeholderPathsBetween). The caller has already
   *  made the commits it names available through another call. */
  read(args: string[]): Promise<GitResult>;
}
```

All of them use the existing memoised `have()`/`need()`. Nothing else in the module changes.

### 2. `shifts/guard.ts`: object reads through `TrustedHistory` (R2)

Pattern: an internal `…In(h, …)` variant takes the history. The exported function opens **one**
`withTrustedHistory(worktree, …)`, and only when there is something to read (`HEAD !== startSha`, or a branch moved).
Most read-only shifts open nothing.

- **`mergeExemptionsIn(h, startSha, head, opts)`**: the same algorithm with
  - `isBase(sha)` → `t === sha || await h.isAncestor(sha, t)`, per tip in `try`, where an error means not base;
  - the merge list → `h.merges(head, [startSha, ...baseTips], [startSha])`;
  - `diffNames` → `h.diffNames`, `merge-base` → `h.mergeBase`;
  - the fast-forward block → `h.mergeBase(head, t)` and `h.isAncestor(...)`, per tip in `try`.

  The exported `mergeExemptions(worktree, startSha, opts)` keeps its signature (tests call it). It returns empty
  exemptions when there are no shas or `HEAD === startSha`. Any `TrustedHistoryError` gives **empty exemptions**
  (fail closed: nothing is exempt).
- **`changedPaths`**: committed names come from `h.diffNames(startSha, head)`, exemptions from `mergeExemptionsIn`, and
  stubs from `placeholderPathsBetween(worktree, startSha, head, names, (a) => h.read(a))`. When the history cannot be
  opened, or `startSha`/`HEAD` cannot be ingested, it **throws** `TrustedHistoryError`; it never falls back to the
  shared store. `dirtyPaths` (`git status`) is unchanged.
- **`runGuard`**: compute `all` in a `try`. On `TrustedHistoryError`, return
  `[{ rule: 'history_unreadable', detail: "The shift's commits could not be read into the runner's private repository for <repo>: <reason>; the guard cannot judge them" }]`
  plus `readonly_role_modified_code` when the role may not commit. `GuardViolation.rule` is a free string
  (`packages/shared/src/events/shift.ts`), so the wire shape does not change. No server code switches on rule names
  (checked).
- **`ownCommitPathsIn(h, input, head)`**: reflog entries as today, then `h.isAncestor(sha, head)` and
  `h.diffNames(parent1, sha)` with `parent1 = (await h.parents(sha))[0]`. An entry that errors is skipped (not own, so
  it is kept). The no-reflog fallback is `h.only(head, [startSha], undefined, { noMerges: true })`. If the history
  cannot be opened, return an empty set: committed out-of-scope paths are then **kept, not restored**, and the guard
  still counts them.
- **`headLeftShiftHistory`** and the inline check in **`discardOutOfScope`**: `head !== startSha && !(await h.isAncestor(startSha, head))`.
  An error counts as "left", so nothing is touched. Extend `DiscardResult.skipped` (a runner-internal type) to
  `{ reason: 'head_moved' | 'history_unreadable'; from; to; why?: string }`. In `supervisor.ts` ~2824 the note for
  `history_unreadable` reads: "The out-of-scope discard was skipped: the shift's commits could not be read in the
  runner's private repository (<why>). Nothing was reverted." `holdCommit` works as today.
- **`restoreOwnPaths` / `discardOutOfScope`**: one history for the whole operation (left check, exemptions, own paths,
  existence). `restorePaths` decides existence with `h.blobAt(from, p) !== null`. The `checkout`/`rm` writes stay in
  the worktree.
- **`existedAtStart`**: `h.blobAt(from, path) !== null`. An error returns false, so the spec is treated as new and the
  e2e route is not taken; the refusal stands. Update the wording in `e2e-change-apply.ts:77` to "HEAD left the shift
  history, or it could not be read".

### 3. `otherBranchViolation` (R3) and `cardHasOwnWork` (R5)

In `judgeMoves`, before the protected-branch excuse:

```ts
if (protectedSet.has(b) && !siblings.has(b) && (readOnlyRole(input) || (await cardHasOwnWork(h, input, now, tip)))) {
  if (shas === undefined) shas = await shiftHeadShas(input);
  if (shas === null) { moved.push(`${b} (provenance unknown: this worktree keeps no HEAD reflog)`); continue; }
  const made = await madeByThisShift(h, input, now, tip, before, shas);
  if (made.why) { moved.push(`${b} (could not be checked in the runner's private repository: ${made.why})`); continue; }
  if (made.made) { moved.push(`${b} (commits made in this worktree)`); continue; }
  input.onWarn?.(/* the existing gate-fixes-4 Rework 2 text */);
  continue;
}
```

The no-reflog case refuses, because a session can set `core.logAllRefUpdates=false` in the shared config. This matches
what non-protected branches get today. Owner commits made in the owner's checkout are not in this worktree's HEAD
reflog, so the existing excuse tests (guard.test.ts ~649/711/718, which commit in `repo.clone`) keep passing.

`cardHasOwnWork`: `h.only(card, [from, tip], 1, { strictNot: true })`. The existing `catch` then returns false, so an
uningestable `tip` or `from` means **no own work** and the move is never excused through this path.

### 4. R6: `netChangedFromBase` without a remote

In `runGuard`, compute the base:

```ts
const noRemote = !input.baseFromOrigin && !(await hasRemote(input.worktree));
const sha = input.baseFromOrigin
  ? input.baseSha
  : noRemote && input.baseBranch ? (await trustedLocalBase(input.worktree, input.baseBranch)) ?? undefined : undefined;
netChangedFromBase(wt, { sha, branch: input.baseBranch, local: noRemote }, paths, input.onWarn);
```

`trustedLocalBase` (`git/local-only.ts`) accepts the local tip only when it equals the runner's own record
(pushable-tips: seeded, `user` idle-window, runner moves), and returns null otherwise. In `netChangedFromBase`, the
"no sha" warning for `local: true` reads "the local <base> is not a tip this runner made or recorded". Blobs are read
through `TrustedHistory`, as today: the local tip is ingested from the clone. Clones with a remote take exactly the
current branch. Nothing else changes for no-remote clones: leave `recordBaseTips`, `cardHasOwnWork`'s `from` and
`internalRefViolations` alone.

### 5. R1d + R4: `git/sync-branch.ts` and `git/local-branch.ts`

`syncWorkingBranchUnlocked`:

1. Compute `a` (auth) outside the `fetch !== false` block.
2. Replace `revParse(repoPath, 'refs/remotes/origin/<wb>')` with
   `withMergeRepo(repoPath, (mr) => originTipStrictIn(mr, wb, a))`, which notes the tip in origin-seen.
   - It throws (origin unreadable): `early(..., 'error', 'fetch-failed', 'could not read origin's <wb>: <redacted first line>')`.
   - It returns null: the existing `origin-missing-branch` result.
   - The commit is not in the clone: fetch it once if the sync skipped its fetch (`fetch: false`), else
     `early(..., 'error', 'fetch-failed', "origin's <wb> (<sha10>) is not in this clone after the fetch")`.
   - Reuse existing `RepoSyncReason` values only: the shared enum is wire API.
3. Ahead/behind: `withTrustedHistory(repoPath, async (h) => [ (await h.only(local, [remote])).length, (await h.only(remote, [local])).length ])`.
   An error gives `early(..., 'error', 'sync-failed', ...)`. Nothing moves.
4. The rest (busy, `merge --ff-only <sha>`, `update-ref ... <sha> <local>`) is unchanged and runs with the sha.

`ensureLocalBranchLocked`: replace `originTip(repoPath, branch, a)` with
`withMergeRepo(repoPath, (mr) => originTipStrictIn(mr, branch, a))`. This is the same single ls-remote, now noted, and
the `GitError` handling is unchanged. `withRepoLock` is re-entrant, so callers that hold the clone lock are fine.

As a result, a sync or branch creation during a shift notes origin's tip. `originTipsFor` (no `sinceMs`) includes it
at guard time, `isSyncOnly` is true, and the move passes. A hand-forged `refs/remotes/origin/<wb>` (or a hand
`update-ref refs/heads/<wb> <session commit>`) is not in origin-seen, so it is still refused, and the sync itself no
longer follows the forged ref.

### 6. R1d: `runs/manager.ts` `resolveCommit`

```ts
private async resolveCommit(clone: string, branch: string): Promise<string | null> {
  if (!isSafeGitRef(branch)) return null;
  const local = await revParse(clone, `refs/heads/${branch}^{commit}`);   // unchanged first choice
  if (local) return local;
  if (await hasRemote(clone)) {
    // origin's tip by ls-remote from the private repository, never refs/remotes/origin/<branch>
    const url = (await git(clone, ['remote', 'get-url', 'origin'])).stdout.trim();
    const a = this.deps.gitAuth && url ? await this.deps.gitAuth(url) : { args: [], env: {} };
    const sha = await withMergeRepo(clone, (mr) => originTipStrictIn(mr, branch, a)).catch(() => null);
    if (sha) {
      if (!(await hasCommit(clone, sha)))
        await git(clone, [...a.args, 'fetch', '--no-tags', '--', 'origin', branch], { env: a.env });
      if (await hasCommit(clone, sha)) return sha;
    }
  }
  return revParse(clone, `refs/tags/${branch}^{commit}`);   // was the bare name, which also resolved refs/remotes/<b>
}
```

Both callers (`prepare` ~455 and the restart update ~1011) keep their error texts. The restart's `merge-base
--is-ancestor` in the run worktree is a run fast-forward check, not a guard decision, so it stays as is (list it in the
PR). The function can be exported as `resolveRunCommit(clone, branch, gitAuth)` so it can be tested directly.

### Files

| File | Change |
|---|---|
| `apps/runner/src/git/trusted-history.ts` | `only` options, `has`, `merges`, `diffNames`, `parents`, `read` |
| `apps/runner/src/shifts/guard.ts` | R2 (`mergeExemptions`, `changedPaths`, `ownCommitPaths`, `headLeftShiftHistory`, `discardOutOfScope`, `restoreOwnPaths`, `existedAtStart`, `restorePaths`), `history_unreadable`, R3, R5, R6 |
| `apps/runner/src/shifts/supervisor.ts` | discard note for `history_unreadable` (~2824) |
| `apps/runner/src/shifts/e2e-change-apply.ts` | reason wording only |
| `apps/runner/src/git/sync-branch.ts` | R1d/R4 |
| `apps/runner/src/git/local-branch.ts` | R4 (ls-remote from the private repo) |
| `apps/runner/src/runs/manager.ts` | `resolveCommit` |
| tests | see below |

No change to on-disk formats, the persisted shift record, the shared protocol or the server.

### Fail-closed summary

| Cannot read | Result |
|---|---|
| shift's commits (HEAD/start) in the private repo | guard: `history_unreadable`; discard skipped, out-of-scope files held uncommitted |
| a base tip / main sha | that merge is not exempt |
| a reflog commit (own paths) | not own, so kept, and the guard still counts it |
| moved protected tip (R5) | no own work, so no excuse |
| HEAD reflog (R3) | protected move refused, "provenance unknown" |
| no-remote base not recorded (R6) | every e2e path counts, with a warning |
| origin in sync / resolveCommit | sync `fetch-failed`/`sync-failed`, nothing moved; run: branch not found |

## Acceptance criteria → design → tests

1. **R1 paths never read `refs/remotes/origin/*` or its reflog.** Already trusted: startBaseSha, recordBaseTips, card
   diff, rebase target, netChangedFromBase, hygiene (table above). Changed: sync-branch and `resolveCommit` (§5, §6).
   Tests (forge `refs/remotes/origin/<b>` plus a `fetch:` reflog entry to a session commit):
   - `sync-branch.test.ts`: the sync fast-forwards to origin's real tip, not to the forged one.
   - new `run-resolve-commit.test.ts` (or `forged-clone-reads.test.ts`): with no local branch, the run uses origin's tip.
   - The existing `forged-clone-reads`, `hygiene-forged-refs` and `supervisor-origin-base` tests already cover the
     other paths; extend them only if a path is uncovered.
2. **Forged loose object changes no guard or hygiene decision.** `guard-forged-refs.test.ts`, with the existing
   `forgeLoose` helper:
   - (a) the tester attack from R2: base tip T forged with X as a parent, so the shared clone says X is an ancestor.
     Expect `tester_edited_non_e2e` naming the path, and the same `mergeExemptions` result as without the forgery.
   - (b) `discardOutOfScope`/`restoreOwnPaths` with a forged reflog commit: the same `discarded`/`kept` as without it,
     or `skipped: history_unreadable`.
   - (c) `headLeftShiftHistory` through `restoreOwnPaths` with `startSha`'s descendant forged: not null only when it
     really descends.
   - (d) HEAD unreadable (forge HEAD's tree object): `history_unreadable`.
3. **R3.** guard tests:
   - (a) a builder card with its own commits, plus a commit on `main` made in the worktree (`checkout main`, commit,
     `checkout` back, or a detached commit followed by `update-ref refs/heads/main`): `commits_on_other_branch` with
     "main (commits made in this worktree)".
   - (b) the existing guard.test.ts ~649/711/718 cases pass unchanged.
   - (c) `core.logAllRefUpdates=false` plus a main move: refused, provenance unknown.
4. **R4.** `sync-branch.test.ts` (or a new `guard-owner-sync.test.ts`):
   - Set up a card worktree and snapshot the branches.
   - Move origin's `main` ahead.
   - Run `syncWorkingBranch({ repoPath, workingBranch: 'main' })` without `busyWorktrees` (local main not checked
     out).
   - Run the guard with `originTips` from `originTipsSeen(wt)`: no `commits_on_other_branch`.
   - Repeat with local `main` deleted first (the `createdHere` path): no violation either.
   - Then forge `refs/remotes/origin/main` plus its reflog to a session commit and `update-ref refs/heads/main` to it:
     refused.
5. **R5.** Protected `main` moved to a tip whose loose object is forged or deleted so that it cannot be ingested; the
   card has commits. Expect `cardHasOwnWork` false (exercise it via `runGuard`), a refusal, and no warn line.
6. **R6.** A no-remote repo (`makeRepo` without origin, or `git remote remove origin`) with a runner-recorded base (call
   `knowClone`/`recordTip`; see how `local-only` tests seed it). A builder edits `e2e/x.spec.ts` and restores it:
   `builder_edited_e2e` absent. The same repo with the local base moved by hand: the path counts, with a warning. With
   origin: the existing `guard-forged-refs` netChangedFromBase tests pass unchanged.
7. **Existing suites pass:** guard*, forged-clone-reads, guard-forged-refs, hygiene*, base-merge-guard (calls
   `mergeExemptions`/`changedPaths`, so expect it to exercise the new path), sync-branch, supervisor-origin-base,
   supervisor-start-notes, e2e-change-apply tests, local-branch, plus `pnpm -C apps/runner typecheck`.
8. **Handoff lists every R1 path:** use the R1 table above.

E2E is left for the tester and probably cannot run in the sandbox (GWP-108 ledger): hygiene.spec, devops.spec (they
need the host DevOps grant and toolchain trust) and the core-loop guard paths.

## Risks and traps

- **Repo lock**: `withMergeRepo` takes the clone lock. `syncWorkingBranch` and `ensureLocalBranch` already hold it, and
  the lock is re-entrant for the same clone. The guard already opens the private repo from `runGuard` (GWP-108), so the
  added opens follow the same order. Do not open a `withTrustedHistory` inside another clone's `withMergeRepo`.
- **Cost**: `changedPaths` now ingests HEAD whenever the shift committed. `computeCardDiff` already does this at every
  handoff, so usually only the delta moves. Open one history per exported call, not per git command.
- **`only()` output size** for the sync counts: fine for thousands of commits. Add `--count` support only if a test
  shows a problem.
- **`history_unreadable` is a new rule string**: it shows up as a refusal with the detail text. Make sure the
  supervisor's refusal formatting has no exhaustive switch on rule names (none found).
- **Behaviour change (intended)**: a protected-branch commit made in this worktree is now refused even when the card
  has its own work (R3). An owner's sync during a shift now passes (R4). A no-remote restored e2e path no longer counts
  (R6). Nothing else should change. If an existing test fails outside these, stop and check it against this design
  first.
- **Merge conflicts**: GWP-168 touches `supervisor.ts` conflict pre-move checks. This card changes only ~2824 there.
