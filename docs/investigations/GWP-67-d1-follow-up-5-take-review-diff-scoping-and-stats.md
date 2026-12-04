# GWP-67: take the review diff scoping and the stats base from origin, not the shared clone

D1 follow-up, backlog item 5. Follows the GWP-13 design report (`GWP-13-d1-part-2-...md`, line 186 and the follow-up note at line 261). The sibling card GWP-68 (release decisions) is out of scope here.

## 1. The question

D1 moved every object read for the review diff into the runner's private merge repository, but two **refs** that steer the review still come from the shared clone, which agent sessions can write:

- the "main" ref that `ownChangedPaths` uses to drop what a merge of `main` brought in (`symbolic-ref refs/remotes/origin/HEAD`, `diffstat.ts:49` and `originHeadSha`, `diffstat.ts:120`);
- the base of `computeDiffStats` (`baseRef`, `diffstat.ts:14`, which reads `refs/remotes/origin/<base>`, then `revParse` of it at `diffstat.ts:156`).

How do we take both from origin or from the private repository, keep the card diff and the stats on the same base, fail closed, and add no network round trip?

## 2. Findings (code as of fc34815a)

### 2.1 Where the shared clone's refs are read

| Site | What it reads | Effect of a forged ref |
|---|---|---|
| `ownChangedPaths` (`diffstat.ts:47-51`) when `mainRef` is not passed | `symbolic-ref refs/remotes/origin/HEAD` | Both callers pass `mainSha`, so this fallback is dead in production. It is still a trap for any future caller. |
| `originHeadSha` (`diffstat.ts:120-124`), used by `computeDiffStats:159` and `computeCardDiff:81` | `refs/remotes/origin/HEAD` → its target → sha | **Narrows the scope.** For example, card commits are `c1` (adds `secret.ts`), `M` (merge of main) and `c2` (adds `icon.tsx`). Point `origin/HEAD` at a ref on `c1`, and `rev-list head ^base ^c1` keeps `M` and `c2`. That range still has a merge, so the "own" paths become `icon.tsx` only, and `secret.ts` is hidden from the reviewers **and** from the stats. The sha is ingested by upload-pack, so the forgery has to be a ref to a real commit, which an agent can easily make. |
| `baseRef` + `revParse` in `computeDiffStats` (`diffstat.ts:155-156`) | `refs/remotes/origin/<base>` (or the local `<base>`) | **Understates the risk tier.** Point it at the card's HEAD and `base...head` is empty: 0 files, tier `small`. |
| `baseRef` in `computeCardDiff` (`card-diff.ts:48`) | `refs/remotes/origin/<base>` exists? | Only the label `diff.base`. The base sha already comes from ls-remote (gate-fixes-2 S9). |
| `computeCardDiff` without a remote (`card-diff.ts:75-79`) | `revParse(worktree, <base>)` | Same as the stats base, on a clone without origin. |

`computeCardDiff` already takes its base from origin: one `ls-remote` (`originTipStrictIn`) and one `fetchOrigin` into the private repository. If origin has no such branch, it uses `trustedLocalBase`. That is the local `refs/heads/<base>` only when it equals the tip this runner recorded in its private `pushable-tips.json` (gate-fixes-4 Rework 1, tested in `gate-fixes-4-devbox.test.ts:254`). That is a runner record, not trust in the shared ref: a forged local ref fails the equality check.

### 2.2 Network calls on the handoff paths today

`ShiftSupervisor.submit` (`supervisor.ts:5351-5384`), for a `diffStats` or `buildHandoff` success:

1. `dropLocalOnlyAtHandoff` (only if `mayCommit`): `dropLocalOnlyCommits` (`rebase.ts:503`) runs one fetch in the **shared** clone, one `fetchOrigin` into the **private** repository and one `ls-remote` (`originTipStrictIn`). That is 3 round trips.
2. `computeDiffStats`: none.
3. `buildHandoff` only: `computeCardDiff` runs one `ls-remote` and one fetch. That is 2 round trips.

| Path | Round trips today |
|---|---|
| `diffStats` (the `code` workflow builder handoff, `workflows/builtin/code.ts:52`) | 3 |
| `buildHandoff` (lean team) | 5 |
| `handoffChecks` fallback `computeCardDiff` (a tester or writer success with checks, `supervisor.ts:4545`) | 2 |

So `computeDiffStats` cannot simply call origin itself: that would add 2 round trips to every `code` builder handoff, which breaks the card's constraint.

### 2.3 Where origin's default branch can come from

- `git ls-remote --symref origin HEAD refs/heads/<base>` is **one** call. It answers the base tip, the default branch name (`ref: refs/heads/<main>\tHEAD`) and its tip (`<sha>\tHEAD`) together. It can replace today's `ls-remote refs/heads/<base>` call one-for-one.
- The private repository has no `refs/remotes/origin/HEAD`. `remote add` does not make one, and `fetch origin <branch>` does not create it. Writing one would be a new write from these paths, which the card does not allow.
- The server's `WorktreeSpec.mainBranch` is optional ("absent: the default branch") and is the project's setting, not origin's HEAD. Using it would change which branch is excluded for some honest cards, and it does not cover the unset case. Not chosen.

## 3. Options

| | A. Each function resolves its own refs from origin | B. **One resolution per handoff, shared** (recommended) | C. Read the private repository's stored `refs/remotes/origin/*`, no network |
|---|---|---|---|
| Trust | origin | origin (ls-remote, fetched into the private repository) | private refs, written only by runner fetches |
| Default branch | ls-remote `--symref` | ls-remote `--symref` (same call) | not available (no `origin/HEAD` there) |
| Network on `diffStats` | +2 (breaks the constraint) | ±0 (replaces dropLocalOnly's private ls-remote and fetch) | ±0 |
| Network on `buildHandoff` | ±0 | −2 | ±0 |
| Diff and stats on the same base | no (two ls-remotes can disagree) | **yes, by construction** | no (the card diff uses ls-remote) |
| Fails closed | yes | yes | stale or missing refs; still no default branch |

**B** is the only option that meets all of these: no shared-clone refs, the same base for the diff and the stats, no extra round trip.

## 4. Design

### 4.1 New module `apps/runner/src/git/review-refs.ts`

This holds the one place that decides the review base and main branch. `DiffBaseError` moves here from `card-diff.ts`, and `card-diff.ts` re-exports it so existing imports keep working. Putting it here avoids an import cycle: diffstat ← review-refs → card-diff.

```ts
export class DiffBaseError extends Error {}

/** The refs a review diff and its stats are measured against. Every sha is a commit in the private repository (or is ingested by sha). */
export interface ReviewRefs {
  baseBranch: string;
  baseSha: string;
  /** `origin/<base>` (from origin) or `<base>` (a runner-recorded local tip). Goes to `diff.base`. */
  label: string;
  /** 'origin': ls-remote and fetched; 'recorded': trustedLocalBase (origin lacks the base, or no remote). */
  baseFrom: 'origin' | 'recorded';
  /** Origin's default branch and its tip from the same ls-remote, fetched. Absent: origin names none, or no remote. */
  main?: { branch: string; sha: string };
}

/** Resolves the refs inside an open private repository (one ls-remote, one fetch). */
export async function resolveReviewRefsIn(mr: MergeRepo, worktree: string, baseBranch: string, auth?: Auth): Promise<ReviewRefs>;

/** The same, opening the private repository (for the supervisor). */
export async function reviewRefs(worktree: string, baseBranch: string, auth?: Auth): Promise<ReviewRefs>;
```

`resolveReviewRefsIn` works like this:

1. If `!isSafeGitRef(baseBranch)`, throw `DiffBaseError`.
2. **If there is a remote** (`hasRemote(worktree)`, which reads the clone's config, as today):
   - `const o = await originBaseAndHeadIn(mr, baseBranch, auth)` (4.2). If it throws, throw `DiffBaseError(\`origin could not be asked for ${baseBranch}: …\`)`, the same text as today, so `card-diff.test.ts:105` (`/could not be asked/`) keeps passing.
   - If `o.tip` is set, run **one** `fetchOrigin(mr, unique([baseBranch, o.head?.branch]), auth)`. If `!hasCommitIn(mr, o.tip)`, throw `DiffBaseError(\`origin's ${base} (${sha10}) could not be fetched\`)` (as today). Set `main = o.head` only when `hasCommitIn(mr, o.head.sha)`. If main's tip is not there, there is no main exclusion: the scope gets wider, never narrower.
   - If `o.tip` is null (origin has no such branch), use `trustedLocalBase(worktree, baseBranch)` as today, else throw `DiffBaseError(baseMissingOnOrigin(baseBranch))`. Then `baseFrom: 'recorded'`, `label: baseBranch`, and still `main = o.head` (fetch `[o.head.branch]` in that same single fetch call).
   - `label = \`origin/${baseBranch}\`` when `baseFrom === 'origin'`. This replaces `baseRef()` here.
3. **If there is no remote**: use `trustedLocalBase(worktree, baseBranch)`, else throw `DiffBaseError(\`the diff base ${baseBranch} was not found, or its tip is not one this runner made or recorded\`)`. Here `label = baseBranch` and there is no `main`. Today this path reads the local branch as it is: see 5, change 6.
4. It never reads `refs/remotes/origin/*` or `origin/HEAD` of the shared clone, and it writes no ref in either repository. The fetch updates the private repository's tracking refs exactly as the existing `fetchOrigin` calls do.

### 4.2 `merge-repo.ts`: one ls-remote for the base and the default branch

```ts
/**
 * One `ls-remote --symref origin HEAD refs/heads/<branch>` in the private repository: origin's tip of `branch` (null: no
 * such branch) and origin's default branch with its tip (null: origin names none). Throws GitError when origin cannot be asked.
 */
export async function originBaseAndHeadIn(mr: MergeRepo, branch: string, auth?: Auth):
  Promise<{ tip: string | null; head: { branch: string; sha: string } | null }> {
  const args = [...(auth?.args ?? []), 'ls-remote', '--symref', 'origin', 'HEAD', `refs/heads/${branch}`];
  const r = await gitIn(mr, args, { env: auth?.env ?? {}, timeoutMs: 120_000 });
  if (r.exitCode !== 0) throw new GitError(args, r);
  const lines = r.stdout.split('\n').map((l) => l.trim());
  const tip = lines.find((l) => l.endsWith(`\trefs/heads/${branch}`))?.split('\t')[0] ?? null;
  if (tip !== null && !SHA.test(tip)) throw new GitError(args, { ...r, stderr: 'ls-remote gave no sha' });
  const name = /^ref:\s+refs\/heads\/(\S+)\tHEAD$/m.exec(r.stdout)?.[1];
  const headSha = lines.find((l) => /^[0-9a-f]{40,64}\tHEAD$/.test(l))?.split('\t')[0];
  return { tip, head: name && headSha && isSafeGitRef(name) ? { branch: name, sha: headSha } : null };
}
```

Do not pass `--exit-code`: HEAD matches in any non-empty repository, so "base missing" is "no `refs/heads/<base>` line". A `HEAD` sha without a `ref:` line (an old server without the symref capability) gives no main, which is the same as today with no `origin/HEAD`. GWP-68 can reuse this helper. It is read-only, so the two cards should agree on this one helper rather than add a second one.

### 4.3 `diffstat.ts`

- `ownChangedPaths`: **remove** the `symbolic-ref refs/remotes/origin/HEAD` fallback (lines 47-51). `mainRef` undefined now means "no main exclusion". Keep the signature (`card-diff`, `computeDiffStats` and the new tests use it).
- **Delete** `originHeadSha` (no other callers; `grep` confirms only `diffstat.ts` and `card-diff.ts` use it).
- Keep `baseRef` for `proposeChecks` (`supervisor.ts:4486`: check detection, not review scoping; out of scope, see 8). `computeDiffStats` and `computeCardDiff` stop calling it.
- `DiffInput` gets `refs?: ReviewRefs` and `auth?: Auth`. `computeDiffStats`:

```ts
const clone = await cloneRootOf(wt);
if (!clone) throw new DiffBaseError(`${wt} is not in a git clone`);
const headSha = await gitOk(wt, ['rev-parse', 'HEAD']);
const out = await withMergeRepo(clone, async (mr) => {
  const refs = input.refs ?? (await resolveReviewRefsIn(mr, wt, input.baseBranch, input.auth));
  const bad = await ingestForDiff(mr, [
    { sha: headSha, what: "the card's commit" },
    { sha: refs.baseFrom === 'recorded' ? refs.baseSha : null, what: `the diff base ${refs.label}` },
  ]);
  if (bad) throw new DiffBaseError(`the diff could not be read into the runner's private repository: ${bad}`);
  if (!(await hasCommitIn(mr, refs.baseSha))) throw new DiffBaseError(`the diff base ${refs.label} is not in the runner's private repository`);
  const mainSha = refs.main && (await hasCommitIn(mr, refs.main.sha)) ? refs.main.sha : undefined;
  // … then exactly as today: cardPlaceholders(wt, refs.baseSha, where), ownChangedPaths(wt, refs.baseSha, mainSha, where), numstat
});
```

When `refs` is passed, `computeDiffStats` makes **no** network call. When it is not passed (direct callers and tests), it resolves the refs itself. The main sha is no longer ingested from the shared clone: it came from origin.

### 4.4 `card-diff.ts`

`computeCardDiff(worktree, baseBranch, auth?, refs?)`: replace lines 48-79 with `const refs = given ?? await resolveReviewRefsIn(mr, worktree, baseBranch, auth)`. Ingest `headSha`, plus `refs.baseSha` only when `baseFrom === 'recorded'`. Use the same `hasCommitIn` checks as 4.3. Use `mainSha` from `refs.main`, and `label = refs.label` for `diff.base`. Everything from line 91 down stays the same. Add `refs` to the returned `CardDiff` (optional field, not sent to the server) so tests can assert agreement. The imports of `baseRef`, `originHeadSha`, `hasRemote`, `revParse`, `originTipStrictIn`, `fetchOrigin` and `trustedLocalBase` move or go.

### 4.5 `rebase.ts`: `dropLocalOnlyCommits` reuses the resolved base (keeps the network count)

Add an optional trailing parameter `known?: { originSha: string | null }`. When it is given:

- skip the private `fetchOrigin(mr, [baseBranch], a)` (line 518) and the `originTipStrictIn` (line 519);
- use `known.originSha`, where `null` means origin has no such branch and the function returns `[]` as today;
- still check `hasCommitIn(mr, sha)`.

Keep the shared-clone fetch at line 513: it is for the agent's own view and is not part of this card. The existing callers and tests (`gate-fixes-4-devbox.test.ts:122`) pass nothing and behave as today.

### 4.6 `supervisor.ts` (`submit`, lines 5351-5384)

Resolve the refs once, before the local-only drop, with the auth the build handoff uses today:

```ts
if (outcome.kind === 'success' && (outcome.data === 'diffStats' || outcome.data === 'buildHandoff')) {
  const url = (await git(s.worktree.path, ['remote', 'get-url', 'origin'])).stdout.trim();
  const creds = this.deps.shiftCredentials?.(msg.postAs);
  let refs: ReviewRefs;
  let auth: Auth | undefined;
  try {
    auth = url && creds?.appFor?.(url) ? await creds.auth(url) : undefined;
    refs = await reviewRefs(s.worktree.path, s.worktree.baseBranch, auth);
  } catch (err) {
    return rejected(`the review diff could not be measured: ${errText(err)}. Try the handoff again`);
  }
  if (msg.agent.permissions.mayCommit) {
    // leftoversCommit, dropLocalOnlyAtHandoff(s, { originSha: refs.baseFrom === 'origin' ? refs.baseSha : null }), sealSignOff: as today
  }
  stats = computeDiffStats({ …, refs })   // wrapped in the same try/rejected as the card diff
  if (outcome.data === 'buildHandoff') cd = await computeCardDiff(path, base, auth, refs);
}
```

`dropLocalOnlyAtHandoff` passes `known` through to `dropLocalOnlyCommits`. The refs stay valid after `dropLocalOnly` rebases the branch: they name origin's commits, and only `HEAD` moves, which both functions read afresh. `handoffChecks` (`supervisor.ts:4545`) keeps calling `computeCardDiff(wt.path, wt.baseBranch)`, which resolves the refs itself: 2 round trips, the same as today.

### 4.7 Round trips after the change

| Path | Today | New |
|---|---|---|
| `diffStats` (mayCommit) | 3 (shared fetch, private fetch, ls-remote) | 3 (shared fetch, ls-remote `--symref`, private fetch of base+main) |
| `buildHandoff` (mayCommit) | 5 | 3 |
| `handoffChecks` fallback | 2 | 2 |
| `diffStats` by a role without `mayCommit` (custom workflows only) | 0 | 2. This is the price of trusting origin. No builtin workflow hits it. |

## 5. Behaviour changes for honest cards (Requirement 5, AC 5)

Each change below needs its own test (section 6, T6 to T8).

1. **No local `origin/HEAD`, now origin's default branch.** A clone made from an empty repository (as `makeRepo()` in the tests does) or one whose `origin/HEAD` was removed had no main exclusion. A card on `work` that merged `main` then had all of main's new files counted as its own, which overstated the stats and often made the tier `large`. Now the scope is only the card's own paths. The diff gets smaller and correct; it never hides the card's own change.
2. **Stale local `origin/HEAD`, now origin's current default.** For example, origin renamed `master` to `main` and the clone still points at `origin/master`.
3. **Main's tip is origin's current tip,** not the shared clone's last fetch. Because origin's main only moves forward, this can only exclude more of main's commits that the card actually merged. The card's own commits are never on origin's main.
4. **The stats base is origin's current base tip** (as the card diff already was). `<base>...HEAD` diffs against the merge base, so a base that only moved ahead changes nothing for a card that did not merge it. On the `buildHandoff` path, the stats and the card diff now share the **same** base and main by construction. Today a stale shared ref could make them disagree.
5. **Fail closed on the `diffStats` path.** If origin cannot be asked, a `code` builder's handoff is now refused with "the review diff could not be measured: origin could not be asked for <base>: …. Try the handoff again". Today it was measured from the shared refs. This matches the `buildHandoff` path since gate-fixes-2 S9. The same applies when origin lacks the base and the local one is not a recorded tip (`baseMissingOnOrigin`): today the stats used that untrusted local branch.
6. **No remote:** the base is the local branch only when it is the tip this runner recorded (`trustedLocalBase`), else the handoff is refused. Today the local branch was used as it was. A hand commit on the local base during a session would be refused here, the same rule the rebase applies (gate-fixes-4).

## 6. Tests (new file `apps/runner/test/review-refs.test.ts`)

Setup: `makeRepo()` (origin with `main`). Push `work` and `main`, then add a later commit on `main` with high-risk paths (as in `card-diff.test.ts:22`). Make the card branch `aom/C-1` off `origin/work` with commits `c1` (`src/secret.ts`, about 210 lines so the honest tier is `large`), a `--no-ff` merge of `origin/main`, and `c2` (`src/ui/icon.tsx`). The private repository root comes from the per-file test setup (the global setup sets it; `card-diff.test.ts` relies on it). For the forged object, copy `forgeObject`/`blobOf` from `private-rebase-diff.test.ts:38` (or move them into `helpers.ts`).

| # | Test | Assert |
|---|---|---|
| T1 | Forged `origin/HEAD`: `git update-ref refs/remotes/origin/evil <c1>`, `git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/evil` | `computeCardDiff(c,'work').changedPaths` equals the honest run (`['src/secret.ts','src/ui/icon.tsx']`, sorted). The diff text contains `secret.ts`. `computeDiffStats` matches honest, and `riskTier` is `large`. |
| T2 | Forged `origin/work` → HEAD (and, a second case, → an unrelated orphan commit) | `computeDiffStats` deep-equals the honest stats, and `riskTier` is the same (`large`). `computeCardDiff().diff.baseSha` is equal. |
| T3 | Both forgeries + forged object (the shared clone's copy of a blob on origin's `main`, as `private-rebase-diff.test.ts:300`) | `computeCardDiff` text, `changedPaths`, `diff.base` (`origin/work`) and `baseSha` equal the honest run. Stats are equal. |
| T4 | `ownChangedPaths(c, base, undefined, where)` with a forged shared `origin/HEAD` | It equals the result with an honest clone and no main, which proves the shared clone is not read. |
| T5 | Fail closed: (a) `remote set-url origin <missing path>`, with the shared refs left honest and present: `computeDiffStats` and `computeCardDiff` reject with `DiffBaseError` and `/could not be asked/`. (b) Base missing on origin, with an untrusted local `work`: both reject with `baseMissingOnOrigin`. (c) No remote and an unrecorded local base: both reject with `DiffBaseError`. | (a) proves there is no fallback to the shared refs. |
| T6 | Honest change 1: the clone has **no** `refs/remotes/origin/HEAD` (`git symbolic-ref -d refs/remotes/origin/HEAD` if present) and the card on `work` merged main | `changedPaths` is only the card's files. Stats `files` equals the card's count (today it would include `src/auth/secret-store.ts` and `migrations/001.sql`). |
| T7 | Honest change 2: the local `origin/HEAD` points at a stale `origin/old` while origin's HEAD is `main` | The scope excludes main's merged commits. `refs.main.branch === 'main'`. |
| T8 | Shared resolution: `const refs = await reviewRefs(c,'work')`, then break origin's URL, then `computeDiffStats({…, refs})` and `computeCardDiff(c,'work',undefined,refs)` | Both succeed with no network. Stats `files` equals `changedPaths.length`. Also `originBaseAndHeadIn` unit cases: base missing gives `tip: null`; a bare origin whose HEAD points to an unborn branch gives `head: null`. |
| T9 | `dropLocalOnlyCommits(..., { originSha })` | With `known` it gives the same result as without. With `{ originSha: null }` it returns `[]`. |

Also run these existing files one by one: `card-diff`, `private-rebase-diff`, `worktrees` (diffstat and risk tier), `lean-v6`, `sandbox-placeholders-leak`, `gate-fixes-4-devbox`, `merge-repo`, `rebase`, `supervisor`. `card-diff.test.ts:35` (`remote set-head`) and `private-rebase-diff.test.ts:353` (`diff.base === 'origin/main'`) must still pass unchanged.

## 7. Acceptance criteria → design

| AC | Design | Test |
|---|---|---|
| A forged `origin/HEAD` does not change `ownChangedPaths` or the scoped diff | main comes from ls-remote `--symref` (4.1, 4.2); the shared-clone fallback is removed from `ownChangedPaths` and `originHeadSha` is deleted (4.3) | T1, T4 |
| A forged `origin/<base>` does not change the stats or the tier | the stats base comes from `ReviewRefs` (origin or a recorded tip); `baseRef` is not used (4.3) | T2 |
| `computeCardDiff` is the same with and without the forged refs | shared `ReviewRefs` (4.4); objects only through the private repository | T3 |
| Fails closed, with no read of the shared clone's refs | `DiffBaseError` from `resolveReviewRefsIn`; no fallback branch exists (4.1) | T5 |
| Honest-card changes are explained and tested | section 5 | T6, T7 (and T5 for the fail-closed changes) |
| Existing tests pass | signatures stay compatible (optional params; `DiffBaseError` re-exported) | the existing files listed in section 6 |

## 8. Risks and notes

- **Order of the checks in `submit`.** If ls-remote fails, a `diffStats` handoff is now refused before `leftoversCommit`. That is fine: nothing was committed yet, and the agent retries.
- **gc in the private repository.** The fetched base and main are held by the private repository's `refs/remotes/origin/*`. A later fetch can move those refs, but only within seconds and inside git's prune grace. The consumers re-check `hasCommitIn` and fail closed, so this is never silent.
- **Auth.** The resolution uses the build-handoff auth expression that gate-fixes-2 S9 chose (the app's token when the repository posts as an app, else git's own). `dropLocalOnly` keeps its own auth for its shared-clone fetch.
- **Out of scope, raised as a backlog suggestion.** `shifts/guard.ts:850` (`otherBranchViolation` adds the shared `origin/HEAD` target to the protected set; a forged one can drop `main` from it), `proposeChecks`' `baseRef` (`supervisor.ts:4486`), and `devops/branch-cleanup.ts:88,126` / `devops/hygiene.ts:700` still read the shared `origin/HEAD`. None of them is the review scope or stats.
- **Do not touch** `git/release-pr.ts` or `release-docs-prep*.ts` (GWP-68).
- **Manual UAT (test plan).** Take one real `code` card that merged main on a development-based repository through review, and check that its scoped diff and risk tier look right.
