# D1 follow-up: the shift guard and runner paths stop trusting the shared clone's refs

## Question

Agent sessions can write the shared clone's `refs/`, `logs/` (reflogs) and `objects/`. Which runner decisions about
sync, provenance, base and ancestry still read them, and how do we move each one to origin reads (ls-remote, as in
GWP-67) or to the runner's private merge repository (D1, GWP-68), with no new network calls and failing closed?

## Findings

### 1. The guard (`apps/runner/src/shifts/guard.ts`)

| Code | What it reads | Attack |
|---|---|---|
| `isSyncOnly` (l.66) | `rev-list tip --not --remotes [before]` in the worktree | `git update-ref refs/remotes/origin/x <own commit>` makes any move of main, a protected branch or another card's branch look like a sync. `otherBranchViolation` and `internalRefViolations` then skip that branch. |
| `madeByThisShift` (l.878) | `rev-list tip --not --remotes refs/heads/<card> [before]` | The same forged ref hides the shift's own commits, so provenance says "not this shift". |
| `fetchedRemoteTip` (l.410) | the reflog subject of `refs/remotes/origin/<b>` | **Not a trust anchor.** `git update-ref -m "fetch: fast-forward" refs/remotes/origin/<b> <sha>` writes exactly the subject it accepts, and `.git/logs` is writable inside the sandbox. Through `recordBaseTips(s, true)` a forged tip goes into `s.baseTips`. `mergeExemptions` then treats the session's own merge as base content (its paths are exempt from the write scope), and `internalRefViolations` uses it as a boundary. The card suggests this function as the fix, but it has the same flaw it is meant to fix. |
| `netChangedFromBase` (l.225) | `baseTarget()` → `refs/remotes/origin/<base>`, then `merge-base` and `rev-parse base:path` in the shared object store | A forged `origin/<base>` that already holds the e2e edit makes a builder's E2E edit look like "no net change". |
| `internalRefViolations` (l.774) | with a remote it already uses trusted shas (GWP-80). Without a remote it uses `baseTarget()`, and a session can still *create* `refs/remotes/origin/<base>` there. Its branch loop uses `isSyncOnly`. | A boundary that hides commits; branch names skipped as "sync". |
| `cardHasOwnWork`, `madeByThisShift`, `isSyncOnly` | `rev-list` in the shared object store | A forged loose object (a commit under a known sha with different parents) changes what is reachable, so a session commit can look reachable from a trusted tip. git does not re-hash loose objects on read. |

### 2. The supervisor (`shifts/supervisor.ts`)

- `startBaseSha` (l.3705): reads origin with `originRefs(wt.path, [base])` (ls-remote, fine). The presence check is
  `hasCommit(wt.path, tip)` in the shared store, and the fallback is `revParse(refs/remotes/origin/<base>)`. The
  fallback only feeds the agent's "Base commit" note (`baseFromOrigin` stays unset), but it is still a clone ref read.
- `recordBaseTips` (l.3761): at the start (with a remote) it reads `refs/remotes/origin/<base|working>`. Mid-shift it
  uses `fetchedRemoteTip` (see above). Both go into `s.baseTips`, which feeds `mergeExemptions` and
  `internalRefViolations`.
- `originHeadWhy` (l.3738) is a field of the `ShiftSupervisor`, which runs many shifts. Shift B's start can overwrite
  or clear shift A's reason before A's `noteUnknownOriginHead` reads it. This affects the text only.
- `proposeChecks` (l.4732): without a remote it uses `baseRef()` from diffstat.ts, the only caller of `baseRef`.

### 3. `git/diffstat.ts`, `git/card-diff.ts`

`computeCardDiff` and `computeDiffStats` are **already safe**. GWP-67 moved them to `resolveReviewRefsIn` (origin
ls-remote plus a private-repo fetch, and ingest by sha). Only the exported `baseRef()` still reads
`refs/remotes/origin/<base>`, and only `proposeChecks` (no-remote branch) calls it.

### 4. `git/rebase.ts`

`rebaseOntoBase` itself is **already safe**: it uses a Rule B sha from `originRefsIn` in the private repository and
runs the rebase in a private worktree. Only the exported `baseTarget()` reads `refs/remotes/origin/<base>`. Its
callers are:

- `guard.ts` `netChangedFromBase` and `internalRefViolations` (no remote), covered above;
- `git/branch-moves.ts:139` `validLink` (sign-off link: commit counts since the base, run in the shared store). This
  decides whether a read-only role is excused for a HEAD move;
- `git/completion.ts:373` `internalRefPreflight`: the range `base..HEAD` for the finalize refusal;
- `git/merged.ts:50` `checkBranchMerged`: the "working branch not found" check, and the fallback target when there is
  no auth.

### 5. `devops/hygiene.ts`

- `hasRemoteRef` (l.454) reads `refs/remotes/origin/<wb>`. It decides `branch_missing` and whether a rewrite check
  runs at all. Origin's answer (`fromOrigin.tips`, l.471) is already in hand a few lines later.
- `rewrittenRemote` (l.160) reads `refs/remotes/origin/<wb>` **and its reflog** (up to 100 old values) to see whether
  origin was force-updated. Both are forgeable: a session can force a realign (local commits stashed, branch reset) or
  hide a rewrite, so dropped commits are rebased and sent again.
- `isAncestor(repo, ...)` (l.152, used at l.163/176/177/628/644/680/681/757) runs in the shared object store.
- `pushTip` already decides in the private repository (`ruleA` with `isAncestorIn`).

### 6. Other `refs/remotes` reads in apps/runner (the card asks for each to be moved or justified)

| Site | Decision? | Verdict |
|---|---|---|
| `git/merged.ts:55-96` `hasRemoteRef` / head fallback | Partly. The merged decision itself already runs in the private repository (ingest plus `originTipIn`). `hasRemoteRef` picks the head sha when there is no local branch and gates the remote delete. | **Move**: with auth, take "origin has the card branch" and its tip from one `originRefsIn(mr, [workingBranch, branchName])`. This replaces the existing `originTipIn(mr, workingBranch)` (still one ls-remote). Without auth, keep the local branch only. |
| `git/sync-branch.ts:157` | Yes: it creates or fast-forwards the local working branch to `origin/<wb>`. | **Out of scope, listed**: it is the owner-triggered "pull the working branch" and moves only a local ref the owner asked for. Rule A still guards every push. Follow-up suggested (backlog). |
| `git/worktrees.ts:512` | It picks the start point of a scratch/detached worktree. | Safe: a read-only detached checkout used for display or tooling, no trust decision. Listed. |
| `git/sync-main.ts:179` | It reads `refs/remotes/origin/<main>` **in the private repository** (`revParseIn(mr, …)`). | Safe: the private repository's tracking refs are written only by the runner's `fetchOrigin`. |
| `git/rebase.ts:440`, `git/sign-off.ts:182` `--remotes=origin` | Which commits to sign off. | rebase.ts:440 runs in the private worktree, so it is safe. sign-off.ts:182 (`sealBranch`, shared clone) only *excludes* commits from sign-off. A forged ref can make it sign off fewer commits, and the DCO check at finalize reads the private repository, so this fails closed. Listed. |
| `delivery/commit-probe.ts:85`, `git/ci-sources.ts:61` | The sha to report or show (commit probe, CI source listing). | Informational, read after a runner fetch. No guard, base or ancestry decision. Listed. |
| `git/empty-repo.ts:83` | Whether the working branch exists on an empty repository at setup. | Setup-time, before any session runs in the clone. Listed. |
| `vaults/sync.ts:163,213,220` | Vault repositories, not card clones. | Out of scope (vault clones are not shared with card sessions). Listed. |
| `runs/manager.ts:549` | It resolves the branch to deploy in a run. | Not a guard, base or ancestry decision of this card. Listed, with a follow-up. |
| `devops/branch-cleanup.ts:170,263` | It already uses origin's tip from the run's ls-remote. l.263 only deletes a tracking ref. | Safe. |
| `devops/saved-work.ts:125,156,167`, `hygiene.ts:131,421` | Listing and migrating saved-work names, branch list for the report. | Informational or write-side only. Listed. |
| `git/git.ts:535,546` (`branchNames`, `originBranchNames`), `git.ts:631` (`resolveDefaultBranch` local fallback), `delivery/checkout.ts:36`, `graph/gitio.ts:21` | Names for messages, the server's branch picker, graph display. | Informational. GWP-80 already removed `origin/HEAD` from the guard. Listed. |

## Options

**A. Keep the reflog check (`fetchedRemoteTip`) and only drop `--remotes`.** This does not work: the reflog is as
writable as the ref.

**B. Ask origin at every decision (ls-remote per guard run, per hygiene check).** This adds network calls, which the
card forbids, and it makes the guard depend on the network.

**C (recommended). A runner-owned record of origin's tips, plus ancestry in the private repository.**

- Every origin tip the runner *already* learns goes into an in-memory, per-clone registry owned by the runner
  (`OriginSeen`). The sources are ls-remote answers, the runner's own fetches (their `--porcelain` output, git ≥ 2.41;
  the runner already requires 2.45.1 via `MIN_FETCH_GIT`) and the runner's own pushes. Nothing is read back from refs
  or reflogs. No call is added: the existing calls just report what they saw.
- Sync and provenance decisions use "reachable from a sha origin had" (the registry, the shift's recorded base tips,
  the shift's start-of-shift origin read) instead of `--remotes`.
- Every ancestry question goes to the private merge repository. Shas come in by `ingest` (upload-pack plus index-pack,
  so each object is re-hashed and a forged loose object fails the transfer instead of changing the answer) or are
  already there from an origin fetch. `ingest` is a local `file://` fetch, not a network call.

## Design

### New module `apps/runner/src/git/origin-seen.ts`

```ts
/** Origin tips the runner itself learned (ls-remote answers, its own fetch output, its own pushes). In memory only. */
export interface SeenTip { branch: string; sha: string; atMs: number; how: 'ls-remote' | 'fetch' | 'push' }
export async function noteOriginTips(cloneDir: string, tips: Iterable<[branch: string, sha: string | null]>, how: SeenTip['how']): Promise<void>;
export async function originTipsSeen(cloneDir: string, o?: { branches?: string[]; sinceMs?: number }): Promise<string[]>;
export function resetOriginSeen(): void; // tests
```

- Key: `cloneKey(cloneDir)` from pushable-tips.ts (the real path of the common `.git`), so worktrees and the main clone
  share one entry. Accept only `SHA` strings and `isSafeGitRef` branches. Cap at about 5,000 entries per clone (drop
  the oldest).
- In memory is enough. A restart loses mid-shift tips, so fewer things count as sync or base content. That is fail
  closed, and the shift record keeps what it recorded (`baseTips`, `originStartTips`).

Hook points (the only writers), all on existing calls:

1. `git.ts` `originRefs` and `originTip`, after a successful parse: `noteOriginTips(cwd or GIT_DIR's clone, tips, 'ls-remote')`.
   For the private repository (`env.GIT_DIR = mr.path`), use `mr.clone` as the key. Simplest: give `originRefs` and
   `originTip` an optional `noteFor?: string` (the clone dir), passed by `originRefsIn`, `originTipStrictIn` and the
   worktree callers.
2. `merge-repo.ts` `originTipInOrWhy`, `originBaseAndHeadIn`: note the tip (and HEAD's branch tip) for `mr.clone`.
3. A small `runnerFetch(cwd, args, opts)` helper in git.ts. It adds `--porcelain` to the runner's fetches **in the
   shared clone** and notes every `refs/remotes/origin/<b>` line (`<flag> <old> <new> <ref>`, skip deletions and the
   zero id). Use it in `rebaseOntoBaseUnheld` (l.246), `dropLocalOnlyCommits` (l.523), `architectFetch`,
   `architectMergeMain`, `merged.ts` (both fetches), `sync-branch.ts`, `worktrees.ts:511`, hygiene's `fetch --prune`,
   `ci-sources.ts`, `commit-probe.ts`. These are the same fetches as today with one flag added. Keep stderr handling
   as is.
4. Pushes: after `pushFrom` / `pushFastForwardFrom` succeed (merge-repo.ts), note `dst`'s branch → `sha` for `mr.clone`.
   Also note it where worktrees.ts:367 and hygiene.ts:527 move the clone's tracking ref after a push. This replaces the
   "update by push" reflog case.

### `fetchedRemoteTip` is removed

Delete it from guard.ts and its export from supervisor.ts. `recordBaseTips(s, true)` uses
`originTipsSeen(clone, { branches: [base, working], sinceMs: s.startedAtMs - 1000 })` instead. The three tests in
base-merge-guard.test.ts that call it (l.278-370) keep their scenarios. They now simulate the other shift's fetch or
the landing push through `runnerFetch` / `noteOriginTips` instead of raw `git fetch` / `git push`. The last one
becomes: "a hand-moved `refs/remotes/origin/<base>` with a forged `fetch:` reflog subject adds no base tip".

### Shift start (`supervisor.ts`)

- `startBaseSha`:
  - Read origin once with `withMergeRepo(clone, mr => originRefsIn(mr, [base, working, main].filter(safe), a))`. This
    is the **same single** `ls-remote --symref`, just more branch arguments, and it now runs from the private
    repository, so it never reads the worktree's config.
  - Store `s.originStartTips = Object.fromEntries(tips)` (persisted) and set `s.originHead` as today.
  - The presence check moves to the private repository: `hasCommitIn(mr, tip)`, else `ingest(mr, tip)` from the
    shared clone (re-hashed). If both fail, `baseFromOrigin` stays unset and the cause is recorded.
  - **Delete the `refs/remotes/origin/<base>` fallback.** With no origin answer, `baseSha` stays undefined. The
    existing warn ("no base commit for the agent") already covers that.
  - On a failed read, record `s.originReadError = { repo, branch: base, reason: firstLine }` (from `OriginReadError`:
    it already carries repo, refs and a redacted first line) and set `s.originHeadWhy` (see below).
- `preShift.base` (the pre-shift rebase's Rule B sha) still wins, as today. It came from `originRefsIn` too, and the
  hook has already noted it.
- `recordBaseTips(s, onlyFetched=false)`:
  - With a remote: add `s.baseSha` when `baseFromOrigin`, plus `s.originStartTips[base]` and
    `s.originStartTips[working]`. **No ref read.**
  - Without a remote: keep `refs/heads/<b>` read at the start (unchanged behaviour; this card is about
    `refs/remotes`), and drop the `refs/remotes/origin/<b>` read (with no remote it can only be forged).
- `recordBaseTips(s, true)`: `originTipsSeen` as above.
- `originHeadWhy`: remove the class field. Add `originHeadWhy?: string` to `ActiveShift` and `PersistedShift`, and to
  the resume copy at l.1047/1113 and the persist at l.835. `startBaseSha` writes `s.originHeadWhy`, and
  `noteUnknownOriginHead(s)` reads `s.originHeadWhy ?? 'not read at the shift start'`. It no longer clears a shared
  field. This is text only: no decision reads it.

### Guard (`guard.ts`)

New `GuardInput` fields (filled in `guardInput()` from the shift record):

```ts
/** Shas origin had, as the runner itself learned them (start ls-remote, OriginSeen since the start, baseTips, mainShas). */
originTips?: string[];
/** The start-of-shift origin read failed: named in a refusal so the owner sees why a move could not be confirmed. */
originReadError?: { repo: string; branch: string; reason: string };
```

`guardInput()` sets
`originTips = unique([...Object.values(s.originStartTips ?? {}), ...await originTipsSeen(clone), ...s.baseTips, ...s.mainShas])`.
With `sinceMs` unset this includes every tip seen for the clone: a sha origin ever had is never a session's own
commit, because sessions cannot push. `guardInput` is synchronous today, so either make it async or compute
`originTips` in the two call sites before calling it. The builder chooses; keep a single place.

New helper `apps/runner/src/git/trusted-history.ts` (ancestry in the private repository):

```ts
export class TrustedHistoryError extends Error {}   // message names repo, sha/branch and git's first line
export interface TrustedHistory {
  /** commits reachable from `tip` and from none of `not`, read in the private repository */
  only(tip: string, not: readonly string[], max?: number): Promise<string[]>;
  isAncestor(a: string, b: string): Promise<boolean>;
  mergeBase(a: string, b: string): Promise<string | null>;
  blobAt(commit: string, path: string): Promise<string | null>;
}
export function withTrustedHistory<T>(worktree: string, fn: (h: TrustedHistory) => Promise<T>): Promise<T>;
```

- It opens `withMergeRepo(cloneRootOf(worktree))`. Each sha is made available once (memoised): if it is
  `hasCommitIn(mr)`, use it; otherwise `ingest(mr, sha, { what })`.
- For a **`not`** sha (an exclusion), a failed ingest drops it and records a note. Fewer exclusions means more commits
  count as new, which is fail closed.
- For a **`tip`/`a`/`b`** sha, a failed ingest throws `TrustedHistoryError`.
- No network call: `ingest` is a local upload-pack.

Changes:

- `isSyncOnly(h, tip, before, originTips)` → `(await h.only(tip, [...originTips, ...(before ? [before] : [])], 1)).length === 0`.
  On a `TrustedHistoryError` it returns false (not a sync), and the guard judges the move as before.
- `madeByThisShift(h, input, tip, before, shas)` → `h.only(tip, [...originTips, cardTip, ...(before ? [before] : [])])`.
  On a `TrustedHistoryError` it returns true and the detail says `(<b>: could not be checked in the runner's private
  repository: <reason>)`.
- `cardHasOwnWork` → `h.only(cardTip, [from, tip], 1)`.
- `otherBranchViolation`: wrap the loop in one `withTrustedHistory`, and open it only when some branch moved (the
  common case opens nothing). When it refuses and `input.originReadError` is set, append:
  `; origin of <repo> could not be read for <branch> at the shift start (<reason>), so a move to origin's tip could not be confirmed`.
- `internalRefViolations`: same `isSyncOnly` change. Without a remote, `base = trustedLocalBase(worktree, baseBranch)`
  instead of `baseTarget`. The `commitsWithInternalRef` call gets an optional `run` (git in the private repository
  after ingesting HEAD and the boundary), so messages are read from re-hashed objects.
- `netChangedFromBase(worktree, trustedBase | undefined, paths)`:
  - The base is `input.baseFromOrigin ? input.baseSha : (no remote ? trustedLocalBase(...) : undefined)`.
  - `mergeBase(base, HEAD)` and `blobAt(base, p)` run through `TrustedHistory`. The worktree side stays
    `hash-object` of the file on disk.
  - No trusted base, or a `TrustedHistoryError`, returns all paths. That is the existing fail-closed fallback, now with
    an `onWarn` line naming the repo, the branch and the reason.

Out of scope for the guard (listed in the PR): `mergeExemptions`, `changedPaths`, `ownCommitPaths` and
`headLeftShiftHistory` also run `merge-base`/`diff` in the shared store. They now get only trusted `baseTips`, which
closes the forged-tip path (the serious one). Moving their object reads to the private repository is a larger change
and is suggested as a follow-up.

### `baseTarget` / `baseRef` are removed

- Delete `baseTarget` (rebase.ts) and `baseRef` (diffstat.ts) so nobody reintroduces them.
- `branch-moves.ts` `validLink` (sign-off):
  - `RunnerChainInput` gets `baseSha?` (the guard passes `input.baseFromOrigin ? input.baseSha : undefined`, or
    `trustedLocalBase` without a remote).
  - Count `from` and `to` commits since that base through `TrustedHistory.only`. No trusted base, or an error, means
    the link is invalid (already fail closed).
- `completion.ts` `internalRefPreflight`: use the origin tip finalize already reads (`originTipInOrWhy` at l.481;
  thread the sha into the preflight, or call the preflight after it). Without a remote, use `trustedLocalBase`. If
  origin's tip is unknown, refuse with "origin of <repo> could not be read for <base>: <reason>". Run
  `commitsWithInternalRef` with the private-repository `run`.
- `merged.ts` `checkBranchMerged`:
  - With auth, one `originRefsIn(mr, [workingBranch, branchName])` replaces `originTipIn(mr, workingBranch)` (still
    one ls-remote). It gives `targetSha` and `originHasBranch` (which replaces `hasRemoteRef` for the head fallback and
    the remote delete). The head fallback to `refs/remotes/origin/<branch>` uses origin's sha, fetched into `mr` by
    the existing `fetchOrigin` (add `branchName` to that fetch's branch list; same single fetch).
  - Without auth, target = `trustedLocalBase(repoPath, workingBranch)`; if none, return
    `merged: false, reason: 'the working branch … could not be confirmed (no origin access and no runner-recorded tip)'`.
  - An origin read failure returns `merged: false` with the `OriginReadError` text.
- `supervisor.ts` `proposeChecks` without a remote: use `trustedLocalBase(wt.path, base)` with the tree read in the
  private repository (as the remote branch already does). If none, warn and propose nothing.

### Hygiene (`devops/hygiene.ts`)

- Move the `branch_missing` decision after the origin read:
  `originHas = online ? fromOrigin.tips.get(wb) != null : null`.
  - `!hasLocal && originHas === false` → `branch_missing` (as today).
  - `!hasLocal && originHas === null` (origin unread) → `mark(res, 'error', "origin of <repo> could not be read for <wb>: <unreadWhy>")` and `done()`.
  - Drop `hasRemoteRef`. The rewrite check runs when `online && originSha && tip`.
- `rewrittenRemote(repo, wb, originSha, mr)` reads no ref or reflog:
  - `olds` = the runner's own record of origin's earlier tips:
    `originTipsSeen(localPath, { branches: [wb] })` (the hygiene fetch's porcelain output and earlier ls-remote reads),
    plus `latestTip(localPath, refs/heads/<wb>)` when that record is `pushed` or `how === 'merged'` (hygiene's
    fast-forward to origin). Exclude `originSha`.
  - Same logic as today, with `origin` = `originSha` and every `isAncestor` = `isAncestorIn(mr, …)` after ingesting
    `tip` (`ingest`) and having `originSha` (`fetchOrigin` is not needed: ingest it from the shared clone, where
    hygiene's own fetch put it). An old sha that cannot be ingested is skipped.
  - `unique` = `rev-list tip --not originSha ...olds` in `mr`.
  - Known gap, stated in the PR: the first hygiene run after the upgrade has no earlier tip on record, so a force-push
    that happened before it is not detected as a rewrite. It is then handled as "diverged": `divergedTrusted` → Rule A.
    An untrusted tip is NOT PUSHED, and a trusted one is rebased onto origin in private. The registry fills on the
    first run.
- The other hygiene ancestry checks (l.628/644/680/681/757): replace `isAncestor(repo, a, b)` with a helper that
  ingests both shas into the run's merge repository (`withMergeRepo(spec.localPath)`, opened once for the decision
  block) and asks `isAncestorIn`. If an ingest fails, mark an error and do nothing for that branch (fail closed). No
  network: `originSha` is already in the shared clone from the run's fetch, and ingest is local.

### Fail-closed messages (requirement 5)

One formatter, `originReadFailed(repo, branch, reason)` →
`origin of <repo> could not be read for <branch>: <first line>`. Reuse `OriginReadError` and `redactOriginReason`
from git.ts. A private-repository failure reads
`<what> (<sha10>) could not be read into the runner's private repository for <repo>: <reason>`.

- The guard refuses (commits_on_other_branch with the note), or counts every path for builder_edited_e2e.
- diff and rebase already throw `DiffBaseError` / `RebaseError`.
- Hygiene marks `error`.
- Finalize's preflight refuses.
- `checkBranchMerged` returns not merged.

Nothing falls back to a clone ref.

### Network budget (requirement / AC "no new network calls")

| Flow | Before | After |
|---|---|---|
| Shift start | 1 `ls-remote --symref` (worktree) | 1 `ls-remote --symref` (private repository, more branch args) |
| Guard | 0 | 0 (ingest is local) |
| Mid-shift base tips | 0 (reflog read) | 0 (registry) |
| Rebase / finalize / diff | unchanged | unchanged (`--porcelain` flag only) |
| `checkBranchMerged` | 1 ls-remote + fetches | 1 ls-remote (two branches) + the same fetch (one more branch arg) |
| Hygiene | fetch + 1 ls-remote 'all' + private fetch in pushTip/rebase | unchanged |

Test: wrap `setGitAfterHook` (git.ts l.245) to count `fetch`/`ls-remote`/`push` argv per flow, for a shift start, a
guard run and a hygiene run, before and after (assert exact counts).

## Acceptance criteria mapping

1. **Forged `refs/remotes/origin/x` at a session commit, guard still refuses.** `isSyncOnly` and `madeByThisShift` no
   longer read `--remotes`; they use `originTips` plus private-repository `only()`. Test in a new
   `apps/runner/test/guard-forged-refs.test.ts`:
   - A builder card with no own commits beyond `baseSha` moves `main` (protected) to a session commit. Another card's
     branch (`guildwise/gwp-999-x`, created before the shift) moves to a session commit made in this worktree. Then
     `git update-ref -m "fetch: fast-forward" refs/remotes/origin/x <commit>`.
   - Expect `commits_on_other_branch` naming both.
   - Note: today a protected-branch move is only *warned* when the card branch has own work (gate-fixes-4 Rework 2).
     That stays as is, so the test uses a card with no own work.
2. **Genuine syncs and own commits still recognised.** A move of `main` to a tip noted by `noteOriginTips` (simulating
   another shift's runner fetch) is accepted. The shift's own commit on another card branch is still refused as
   "commits made in this worktree". All existing guard tests pass, and base-merge-guard's three `fetchedRemoteTip`
   tests are rewritten as described.
3. **Forged `refs/remotes/origin/<base>` plus reflog.** There are no readers left (`baseTarget`/`baseRef` are deleted,
   `startBaseSha` has no fallback, `recordBaseTips` uses the record and the registry). Test: the same clone with and
   without the forgery gives equal results for `computeCardDiff`, `netChangedFromBase`, `rebaseOntoBase`, the
   start-time `startBaseSha`/`recordBaseTips`, and `validLink`. Drive the supervisor parts through the existing
   supervisor test helpers or extract them as functions.
4. **Hygiene with a forged `refs/remotes/origin/<wb>` (and reflog).** Same `hygieneRepo` result (actions, rewritten,
   pushed) with and without the forgery, in three cases: a plain in-order case, a real force-push (record seeded by
   a first run), and a forged reflog that pretends a rewrite.
5. **Forged loose object.** Write a loose object into the shared clone's `objects/xx/…` under a known sha (for
   example origin's base tip) with content that adds the session commit as a parent: zlib-deflate
   `commit <len>\0tree …\nparent <session>\nparent <orig parent>…`, written to the path of the *original* sha. If an
   object is already packed, `git repack -a -d` it away first, or forge a sha that is only loose. Then assert the
   guard (`isSyncOnly` via `otherBranchViolation`), `netChangedFromBase`, `rebaseOntoBase` and hygiene's
   rewrite/fast-forward answers are unchanged, or fail closed with the private-repository message, never a wrong
   "sync" or "ancestor".
6. **Fail closed.**
   - Set origin's URL to a missing path for the start read: no `baseSha`, `originReadError` is set, and the guard's
     refusal detail names the repo, the branch and "could not be read".
   - Hygiene with an unreadable origin and no local branch gives an error, not `branch_missing`.
   - `checkBranchMerged` gives merged:false with the reason.
   - `internalRefPreflight` refuses.
   - The diff and rebase failures already exist (`DiffBaseError`, `RebaseError`); add one assertion each on the message.
7. **Concurrent start notes.** Two shifts on one supervisor, one with an origin read that fails (bad URL in its
   clone) and one fine, or both failing with different reasons. Start them with `Promise.all`. Each shift record's
   `originHeadWhy` and each card's note carry its own reason.
8. **No extra network.** The counting test in the "Network budget" section above.

## Risks and traps

- **`--porcelain` and the existing parsing**: fetches that parse stdout today (none found) would change. stderr is
  unchanged. `--porcelain` cannot be combined with `--recurse-submodules=on-demand` output parsing; the runner's
  fetches do not use it.
- **Performance**: `ingest` of a large first tip copies objects into the private repository once. D1 already does this
  for rebases and diffs, so usually only the delta moves. The guard opens the private repository only when a branch
  other than the card's moved.
- **Repo lock**: `withMergeRepo` takes the clone's repo lock. The guard runs at report time; make sure no caller of
  `runGuard` already holds a *different* lock order. `withRepoLock` is re-entrant for the same clone.
- **Merge conflicts**: GWP-116 to GWP-119 touch `supervisor.ts` `handoffChecks`. Expect textual conflicts only.
- **Behaviour change, protected-branch syncs the runner never saw**: an owner's own `git pull` of main mid-shift, to
  a tip no runner read has seen, is no longer a "sync". It is then judged by the existing protected-branch rule
  (warned, not refused, when the card has own work or the role cannot edit). Hygiene's periodic `ls-remote 'all'`
  keeps the registry current, so this is rare. It is the fail-closed direction the card asks for.
- Never record a sha into `OriginSeen` from a ref, reflog or `FETCH_HEAD` read. Only ls-remote answers, the runner's
  own fetch output and its own pushes.

## Follow-ups (suggested to the backlog, not this card)

- Move `mergeExemptions` / `changedPaths` / `ownCommitPaths` object reads into the private repository.
- `sync-branch.ts` and `runs/manager.ts:549`: resolve `origin/<branch>` from ls-remote.
- The protected-branch excuse in `otherBranchViolation` (gate-fixes-4 Rework 2) applies even when `madeByThisShift`
  says the main commits were made in this worktree. Consider refusing in that case.
