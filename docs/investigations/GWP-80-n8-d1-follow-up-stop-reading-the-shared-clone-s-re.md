# GWP-80: stop reading the shared clone's refs in the branch guard, check proposals, hygiene and release facts

## Question

Seven runner code paths still decide from refs in the shared clone (`refs/remotes/origin/HEAD`,
`refs/remotes/origin/<branch>`, `refs/tags/*`). Agent sessions can write those refs. How should each path get its answer
from a trusted source instead (origin through `ls-remote`, the private merge repository, or the server's `mainBranch`)?
The rules: fail closed, add no network calls, and keep behaviour the same when the refs are genuine.

All paths below are under `apps/runner/src` unless stated otherwise.

## Findings

### What exists already (D1)

- `git/merge-repo.ts`: `originBaseAndHeadIn(mr, branch, auth)` does one `ls-remote --symref origin HEAD refs/heads/<b>`
  in the private repository and throws `GitError` when origin cannot be asked. Also `originTipIn`, `originTipInOrWhy`,
  `originTipStrictIn` (all `ls-remote`), `fetchOrigin(mr, refspecs, auth)` (`fetch --no-tags`), `hasCommitIn`,
  `ingest(mr, sha, {what})` (reads a commit from the shared clone by upload-pack, re-hashed: local, no network), and
  `withMergeRepo(clone, fn)` (re-entrant clone lock).
- `git/git.ts`: `originTip(cwd, branch, auth)` (strict `ls-remote` in a given dir, throws), `ruleBTip` (the same, null on
  error), `remoteDefaultBranch` (`ls-remote --symref`, null on error), and `resolveDefaultBranch`. When origin answers,
  `resolveDefaultBranch` runs `remote set-head` and a `fetch` **in the clone**. When origin does not answer it falls back
  to the clone's `origin/HEAD`, then to "the only branch", then to a conventional name.
- `git/release-facts.ts`: `ReadTarget = string | MergeRepo` with `gitAt`/`revParseAt`/`isAncestorAt`. `releaseTagsAt`,
  `releasePointOf`, `componentFactsAt` and `fileAt` already take a `ReadTarget`. Release docs prep (`release-docs-prep.ts`
  `analyse`) already reads everything in the merge repository. It is the pattern to copy.
- `git/review-refs.ts` (GWP-67) is the model for "one ls-remote, one fetch, no fallback". `test/review-refs.test.ts` and
  `test/release-private-reads.test.ts` are the models for forged-ref tests (`symbolic-ref refs/remotes/origin/HEAD
  refs/remotes/origin/evil`, forged tags, forged loose objects).

### The seven sites today

| # | Site | Clone read | What a forged ref does |
|---|------|-----------|---------------------------|
| 1 | `shifts/guard.ts` `otherBranchViolation` (l. 911) | `symbolic-ref refs/remotes/origin/HEAD`, added to `protectedSet` | The code only adds a name, so main is never dropped. But being protected is **not** stricter in every case. A protected branch that is not in a sibling worktree, while the card has commits of its own, gets only a WARN (gate-fixes-4 Rework 2). An unprotected card branch is judged by provenance and refused when this shift made the commits. So pointing a forged `origin/HEAD` at another card's branch turns "refused" into "WARN" for commits the shift made there. That weakens the guard. |
| 1b | `internalRefViolations` (l. 777) | `baseTarget()` → `refs/remotes/origin/<base>` as the `--not` boundary | A forged `origin/<base>` that points at HEAD hides the offending commits from the internal-ref rule. `snapshotBranches` reads only `refs/heads` and is fine. |
| 2 | `shifts/supervisor.ts` `proposeChecks` (l. 4599) | `baseRef()` (`git/diffstat.ts`) → `origin/<base>` if present, else the local `<base>`. The detectors then read the tree in the clone's object store. | Wrong check proposals: the server gets suites from an agent-chosen tree. |
| 3 | `devops/branch-cleanup.ts` | `mainRef` (`origin/<main>`, else `refs/heads/<main>`, else `origin/HEAD`). `originDefault` falls back to the clone's `origin/HEAD`. Per-card `originSha = refs/remotes/origin/<ob>`. `target` comes from hygiene. | **Data loss.** If `target` or `main` is forged to contain a card tip, `whereIsTheWork` says "merged" and an unmerged branch is deleted. A forged `origin/HEAD` takes the real default out of `tidyCtx.originHead`. |
| 4 | `devops/hygiene.ts` `hygieneRepo` | `target = refs/remotes/origin/<wb>` (l. 695), used by the finished-branch delete (l. 707-715) and by cleanup. `tidyCtx.originHead` from the clone's `origin/HEAD` (l. 700), always read. | The same data loss. The l. 707 loop even runs when the fetch or the `ls-remote` failed: `cleanFinishedCards` stops when the fetch failed, but this loop does not. |
| 5 | `git/release-facts.ts` `readReleaseFacts` | `origin/<base>` / `origin/<head>`, falling back to local branches. Tags in the clone, fetched without force; "local tags are used" when the fetch fails. Submodule pointers read in the clone. `classifyPointer` reads the pointed repository's **clone** tags. | Wrong base, commit list, last tag, version facts and submodule states in the release proposal. |
| 6 | `git/release-ship.ts` `shipReleaseCommit` (l. 181) | `revParse(repoPath, refs/tags/<tag>)` added with OR to the `ls-remote --tags` answer | A forged local tag refuses the ship (denial of service). |
| 7 | `git/release-pr.ts` `resolveReleaseBase` (l. 49) → `resolveDefaultBranch` | The clone's `origin/HEAD` fallback when origin cannot be asked. It also writes `set-head` and runs a fetch in the clone. | Wrong release base. Callers: `openReleasePr`, `readReleaseFacts`, `publishRelease`. |

`resolveDefaultBranch` has other callers: `sync-main.ts` l. 105 and l. 214 (architect merge-main), `worktrees.ts`
l. 319, and the supervisor through those. `test/base-branch.test.ts` pins its fallback ("falls back to the local
origin/HEAD when the remote is unreachable"). Those callers stay unchanged: see the decision under site 7.

### Where the guard can get origin's default branch without a new call

The guard runs at handoff and makes no network call. Two `ls-remote` calls already happen when a shift starts:

- the pre-shift rebase, `rebaseInPrivate` (`git/rebase.ts` l. 277): `originTipStrictIn(mr, base)`;
- `startBaseSha` (`supervisor.ts` l. 3642): `ruleBTip(wt.path, base)`, used when the rebase did not run.

Both are `ls-remote origin refs/heads/<base>`. If `HEAD` and `--symref` are added to the same call, it also returns
origin's default branch. That is one call, the same as before.

The server's `mainBranch` (`msg.prepare.syncMain.mainBranch ?? msg.worktree.mainBranch`) is optional: `repo.main_branch`
is nullable in `apps/server/src/dispatcher/claim.ts`. So origin's answer is still needed when no main branch is set.

## Options

**A. Make `resolveDefaultBranch` strict for everyone.** One change. But it changes sync-main, working-branch creation and
architect merge-main when offline, breaks `base-branch.test.ts`, and the card puts that out of scope. Rejected.

**B. One shared strict origin reader, plus a fix at each site that reuses an origin read the site already makes.** No new
calls (several sites make fewer). Release-only strictness, so other callers are untouched. Recommended.

**C. Read everything through the merge repository (fetch, then read `refs/remotes/origin/*` there).** Trusted, but it adds
fetches to the guard and to check proposals, which make no network call today. Rejected for those two sites. It is used
where a fetch already happens (release facts).

## Recommendation (design for the builder)

### 0. Shared helper (`git/git.ts`, `git/merge-repo.ts`)

```ts
// git/git.ts
export interface OriginRefs {
  /** origin's tip of each asked branch (null: origin has no such branch); every head when `branches === 'all'` */
  tips: Map<string, string | null>;
  /** origin's default branch and its tip (null: origin names none) */
  head: { branch: string; sha: string } | null;
}
/**
 * One `ls-remote --symref origin HEAD refs/heads/<b>...` (or `refs/heads/*` for 'all'). Read-only: writes no ref,
 * never reads a ref of the clone. Throws OriginReadError (repo, refs, reason) when origin cannot be asked.
 */
export async function originRefs(cwd: string, branches: string[] | 'all', auth?: Auth, env?: Record<string,string>): Promise<OriginRefs>
export class OriginReadError extends Error { /* repo name, refs asked, first stderr line, redacted */ }
```

- Parse it like `originBaseAndHeadIn`. Keep only lines whose ref starts with `refs/heads/` (glob patterns match the
  tail). Check SHAs and `isSafeGitRef`.
- **Never put `auth.args` into the message.** They can carry an auth header. Build the message from stderr only and pass
  it through `redactGitError` (`git/submodule-fill.ts`). Message format: `origin of <repo basename> could not be asked
  for <refs>: <reason>`.
- In `merge-repo.ts`: `originRefsIn(mr, branches, auth) = originRefs(mr.path, branches, auth, { GIT_DIR: mr.path })`,
  done the way `originTipStrictIn` does it. Re-implement `originBaseAndHeadIn` on top of it, with the same return shape
  and the same `GitError` contract for review-refs, or leave it alone.

### 1. Branch guard (`shifts/guard.ts`, `shifts/supervisor.ts`, `git/rebase.ts`)

- `rebaseInPrivate`: replace `originTipStrictIn(mr, base)` with `originRefsIn(mr, [base])`. Keep the same error →
  `RebaseError` mapping. Add `report.originHead = refs.head?.branch ?? null` (a new optional field on
  `RebaseOpts['report']`).
- `startBaseSha`: when `fromRebase` is set, take `originHead` from `preShift`. Otherwise call `originRefs(wt.path, [base],
  a)` once instead of `ruleBTip`. The base sha is `tips.get(base)` when `hasCommit` holds. On a throw or a missing commit,
  keep today's clone fallback for the base shown to the agent (out of scope), but record that it is untrusted.
- New persisted `ActiveShift` fields, also added to the resume record at l. 806/1003/1064/1165/1209:
  - `originHead?: string | null` (undefined: could not be read);
  - `baseFromOrigin?: boolean` (true only when `baseSha` came from the rebase's Rule B or from `originRefs`).
- `guardInput` (l. 3698): add `s.originHead` (when it is a string) to `protectedBranches`.
- `otherBranchViolation`: **delete l. 911-913** (the symbolic-ref read). The protected set is then exactly `{server
  mainBranch, working branch, base branch, origin's default from the start read}`. That is the same union as today when
  the refs are genuine. To the planner's open question: when the server's main branch and origin's HEAD disagree, both
  stay protected, as today.
- Fail closed: no main branch configured and `originHead` undefined. Log and add a note (`addProgress`) at shift start:
  `origin's default branch of <repo> could not be read (<reason>): the guard protects <wb>, <base>; set the main branch
  in the project settings`. Main is then judged by provenance. A commit this shift made there, or a move with unknown
  provenance (no HEAD reflog), is refused. That is at least as strict as "protected" for anything the shift did; see the
  table above for why protection itself has a WARN exemption. A shift resumed from a record without `originHead`
  behaves the same way.
- `internalRefViolations`: replace `baseTarget(worktree, base)` with the trusted boundary `[startSha, ...(baseFromOrigin
  && baseSha ? [baseSha] : []), ...baseTipShas]`. `baseTipShas` holds only Rule B / fetched tips. In the reword hint use
  `baseSha` instead of `origin/<base>`. With no remote, keep `baseTarget` (there are no origin refs).

### 2. Check proposals (`shifts/supervisor.ts`, `checks/detect.ts`)

- `proposeChecks`: when there is a remote, use `s.baseSha` only when `s.baseFromOrigin`. Otherwise log a warning (`check
  proposal for <card>: origin's <base> of <repo> was not read from origin at shift start: no checks proposed`) and
  return. That is fail closed.
- Read the tree in the merge repository, not in the clone's object store (forged loose objects are a known threat, see
  `release-private-reads.test.ts`). Do it inside `withMergeRepo(cloneRootOf(wt.path), mr => …)`: if
  `!hasCommitIn(mr, sha)`, run `ingest(mr, sha, { what: \`origin's ${base}\` })` (local upload-pack, re-hashed, no
  network), then run the detectors there.
- `detect.ts`: give `detectChecksFromRef` and `detectUnitSuitesFromRef` an optional last parameter `run?: (args) =>
  Promise<GitResult>` (default: `git(worktree, …)`), in the same style as `DiffWhere.run` in `diffstat.ts`. No logic
  change.
- No remote: today's local `<base>` stays.

### 3 + 4. Hygiene and branch cleanup (`devops/hygiene.ts`, `devops/branch-cleanup.ts`)

- In `hygieneRepo`, replace the `originTip(spec.localPath, wb, …)` call at l. 465 with **one**
  `originRefs(spec.localPath, 'all', repo.net)`, run when `remote && fetched`, as today. This is fewer calls than
  today, because cleanup's own `ls-remote --symref` in `originDefault` goes away. From the answer:
  - `originSha = tips.get(wb) ?? null`. The `hasCommit` check and the `online` flag stay as they are.
  - `mainTip = spec.mainBranch ? tips.get(spec.mainBranch) : refs.head?.sha`, kept only when `hasCommit`, else null.
  - `originHead = refs.head?.branch ?? null`.
  - Each finished card's origin tip: `tips.get(card.remoteBranch ?? card.branch) ?? null`.
- Fail closed: when `remote && !online` (fetch failed, `ls-remote` failed, or origin's tip is not in the clone), skip
  **both** the `finishedBranches` loop (l. 707) and `cleanFinishedCards`. Add the note `finished card branches of <repo>
  left for the next run: origin's <wb> could not be read (<reason>)`. When origin has no `<wb>` (`originSha === null`),
  skip them too with a note. Remove l. 698-706 (the clone's `origin/HEAD`) and use `originHead` from the read. With no
  remote, everything stays as today (local `refs/heads/<wb>` and `refs/heads/<main>`).
- `target` is then the sha `originSha` when there is a remote. `merge-base`, `cherry` and `isAncestor` all accept a sha.
- `CleanupInput` changes: `target: string` (a sha with a remote), new fields `main: string | null`, `originHead: string |
  null` and `originTips: Map<string, string | null>`. Delete `mainRef`'s remote part and `originDefault`. Keep the local
  `refs/heads/<main>` lookup only when `!remote`. Per card: `originSha = input.remote ? (originTips.get(ob) ?? null) :
  null`. When `originSha` is not a commit in the clone (`hasCommit`), the origin copy is not deletable this run (note
  it). `pushDeleteFrom`'s lease then uses the origin-read sha.
- "Nothing is changed" (acceptance criterion 4) means no branch, ref or worktree is deleted or moved. The save of the
  owner's uncommitted edits (stash) reads no origin ref and stays as it is, as it does today when the app identity
  fails. The test uses a clean checkout.

### 5. Release facts (`git/release-facts.ts`, `git/submodule-pin.ts`)

Restructure `readReleaseFacts` as `withMergeRepo(repoPath, mr => readFactsIn(mr, …))`, then the submodule check outside
the lock:

1. `resolveReleaseBase(repoPath, p, auth, what, { mr, also: [head] })` (see site 7): one `ls-remote --symref origin HEAD
   refs/heads/<base?> refs/heads/<head>`. It gives `base`, `baseTip` and `headTip`.
2. `baseTip === null` → `fail("the main branch '<base>' does not exist on origin", base)`. `headTip === null` →
   `fail("the working branch '<head>' does not exist on origin yet", base)`. Today a local-only branch was used; it is
   now refused (fail closed).
3. **One** fetch: `fetchOrigin(mr, [base, head, '+refs/tags/*:refs/tags/*'], a)`. This replaces the three clone fetches,
   so there are fewer calls. The forced tag refspec matches docs prep. A failed fetch, or a tip that is not
   `hasCommitIn(mr)`, → `fail("origin's <b> (<sha7>) of <repo> could not be fetched into the runner's merge repository:
   <reason>")`. No "local tags are used" fallback.
4. Every read takes `mr` as its `ReadTarget`: `rev-list --count`, `releaseTagsAt(mr, headTip, baseTip)`, `log`,
   `componentFactsAt(mr, …)`, `fileAt(mr, headTip, 'CHANGELOG.md')`, `submodulesField(mr, headTip, …)`.
   `submodulesField` and `submodulePointersAt` take a `ReadTarget`. `readSubmodules` gets `opts.run` (default: `git` in
   the worktree), so `git config --blob <sha>:.gitmodules` runs in `mr`. The `ls-tree` of the gitlink uses `gitAt`.
5. Lock order: collect the pointer list (path, url, pinned) inside the superproject's lock, then leave it before calling
   `classifyPointer`. Today `readReleaseFacts` takes no lock, so nesting the pointed repository's lock inside the
   superproject's lock would be a new deadlock risk (two repositories that point at each other).
6. `classifyPointer`: `withMergeRepo(local.localPath, mr2 => …)` instead of `withRepoLock(clone)`.
   `fetchOrigin(mr2, ['+refs/tags/*:refs/tags/*'], a2)`. When the pinned commit is not in `mr2`:
   `fetchOrigin(mr2, ['+refs/heads/*:refs/remotes/origin/*'])`, then `fetchOrigin(mr2, [pinned])`. That is the same
   number of calls as today's `fetch origin` plus `fetch origin <pinned>`. Then `releaseTagsAt(mr2, pinned)`,
   `revParseIn(mr2, refs/tags/<latest>)` and `merge-base` through `gitIn(mr2)`. The messages stay the same.

The clone's tags are no longer refreshed by the facts read. The ship (site 6) still fetches tags into the clone, so
agents' local `git tag` keeps working.

### 6. Release ship (`git/release-ship.ts`)

- At l. 181, drop `|| (await revParse(repoPath, \`refs/tags/${p.tag}\`))`. Only the `ls-remote --tags` answer decides.
  An `ls-remote` failure already fails with `could not list the tags of origin: …`; add the repo and tag to that message.
- Leave the clone tag fetch (l. 124) in place. It reads nothing used in a decision, and agents may rely on the clone's
  tags.

### 7. Release base (`git/release-pr.ts`)

```ts
export async function resolveReleaseBase(
  repoPath: string,
  p: { base?: string; forge?: RepoOpenPrPayload['forge'] },
  auth: GitAuth | undefined,
  what: string,
  opts: { mr?: MergeRepo; also?: string[] } = {},
): Promise<(ResolvedReleaseBase & { tips: Map<string, string | null> }) | { ok: false; error: string }>
```

- When `p.base` is set and `also` is empty, make no network call (as today; `openReleasePr` and `publishRelease` read
  their own tips) and return empty `tips`.
- Otherwise run one `originRefsIn(mr, [p.base?, ...also], a)` (or `originRefs(repoPath, …)` without an `mr`). `base =
  p.base ?? refs.head?.branch`. The tip of base is `p.base ? tips.get(p.base) : refs.head.sha`.
- Errors, with no fallback: `OriginReadError` → `` `${what}: origin of <repo> could not be asked for its default branch
  (<reason>). Set the main branch in the project settings.` `` Origin names no HEAD → `` `${what}: origin of <repo> names no
  default branch. Set the main branch in the project settings.` ``. The `ambiguousMainMessage` branch goes away for the
  release path.
- No `set-head` and no fetch in the clone (today's `resolveDefaultBranch` writes both).
- `resolveDefaultBranch` and its non-release callers stay **unchanged** (constraint, acceptance criterion 9).
- `publishRelease` calls it inside `publishLocked`, so pass `{ mr }`. `openReleasePr` calls it before `withMergeRepo`,
  with no `mr`.

### Network calls (constraint)

| Path | Today | After |
|---|---|---|
| Shift start | rebase: 1 `ls-remote` (or `startBaseSha`: 1) | the same call with `--symref HEAD` added |
| Guard, check proposals | 0 | 0 (`ingest` is a local upload-pack) |
| Hygiene | 1 `ls-remote` for `<wb>` + 1 `ls-remote --symref` in cleanup | 1 |
| Release facts | `ls-remote --symref` (no base set) + 3 clone fetches | 1 `ls-remote --symref` + 1 fetch into the merge repository |
| Submodule check | 1–3 fetches in the pointed clone | the same count, into its merge repository |
| Ship | unchanged | unchanged |
| Release base (`openReleasePr` / publish with a base set) | 0 | 0 |

## Acceptance criteria → design

| Acceptance criterion | Covered by | Test (apps/runner/test, bare origin plus a clone, refs forged in the clone only) |
|---|---|---|
| 1 Guard keeps main and the working branch protected | §1: the guard reads no clone ref; `originHead` comes from the start `ls-remote` | `guard.test.ts`: forge `origin/HEAD` → another card's branch the shift committed on; `otherBranchViolation` gives the same violation as with the genuine HEAD. Supervisor test (gate-fixes-4/6 harness): with a forged clone `origin/HEAD`, `s.originHead` is origin's real default, and `protectedBranches` contains it. `guard-internal-ref.test.ts`: forged `origin/<base>` at HEAD still flags. |
| 2 `proposeChecks` unchanged with a forged base | §2 | `handoff-checks.test.ts` (or a new file): forge `origin/<base>` to a commit with other `package.json`/workflows; the proposed suites equal origin's. `baseFromOrigin=false` → no proposal plus a warning. |
| 3 Cleanup deletes the same set | §3+4 | Extend `branch-cleanup.test.ts`: forge `origin/HEAD`, `origin/<wb>` (containing an unmerged card tip) and `origin/<main>`; the deleted set equals the genuine run, and main and `<wb>` are never deleted. |
| 4 Hygiene fails closed on an `ls-remote` failure | §3+4 | `hygiene.test.ts`: make `ls-remote` fail (`setGitAfterHook`, or an unreachable `pushurl`/`url`) after a good fetch, and also with a failed fetch; a finished branch that is merged in a forged `origin/<wb>` is kept; the note names the repo, the ref and the reason; refs are unchanged. |
| 5 Release facts equal | §5 | `release-facts.test.ts` / `release-private-reads.test.ts`: forge `origin/<base>`, a `v*` tag and `origin/<head>` at a commit with another gitlink; `readReleaseFacts` output deep-equals the genuine one, including `submodules`; a forged tag in the pointed repository's clone does not change `latestTag`. |
| 6 Ship ignores a forged local tag | §6 | `release-ship.test.ts`: a local-only tag → the ship goes on; the same tag pushed to origin → refused. |
| 7 Release base | §7 | `release-pr.test.ts`: forged `origin/HEAD` → genuine default; origin unreachable and no base → a clear error, and the clone's `origin/HEAD` is not changed (no `set-head`). |
| 8 Every failure fails closed with repo, ref and reason | `OriginReadError`, plus each site's message | One fail-closed case per site in the tests above. |
| 9 Other `resolveDefaultBranch` callers unchanged | `resolveDefaultBranch` untouched | Existing `base-branch`, `sync-main`, `worktrees` and `supervisor` tests pass. |
| 10 No new network calls; existing tests pass | the table above | The full runner unit suite. |

Notes for the tests: count network calls with `setGitAfterHook` where a test needs it. Use `setMergeRepoRoot` as in
`release-private-reads.test.ts`. Unit tests only, with a 2 minute hang limit.

## Risks

- **Size**: about 7 modules plus tests (well over 200 lines). Already marked large.
- **Persisted shift record**: the new `originHead` and `baseFromOrigin` must be optional. Older records resume with
  "unknown", which fails closed as described above.
- **Release facts behaviour edges**: a working branch only in the clone and not on origin now gives an error instead of
  facts. A failed tag fetch now gives an error. Both are deliberate (fail closed). Say so in the changelog entry.
- **Lock order** in release facts (§5.5). Do not nest the pointed repository's lock inside the superproject's.
- **Secrets**: `OriginReadError` must not include `auth.args`.
- **GWP-78** (release signing) may touch runner release code. Check for conflicts in `release-ship.ts` before merging.

## Out of scope; follow-ups suggested on the backlog

- `isSyncOnly` and `madeByThisShift` in the guard use `rev-list … --not --remotes`, which reads every remote-tracking ref
  of the clone. A forged `refs/remotes/origin/x` at the shift's commit makes a move on main look like a sync. This is a
  bigger hole than site 1, but fixing it changes how the guard recognises syncs.
- Other clone reads that remain: the `startBaseSha` fallback and `recordBaseTips` (`refs/remotes/origin/<b>` at shift
  start), `baseRef`/`baseTarget` in `computeCardDiff`/`netChangedFromBase`, hygiene's `rewrittenRemote` (the clone's
  reflog) and `hasRemoteRef`.
- The clone's object store is still trusted for ancestry checks in hygiene, cleanup and the guard (forged loose objects).
