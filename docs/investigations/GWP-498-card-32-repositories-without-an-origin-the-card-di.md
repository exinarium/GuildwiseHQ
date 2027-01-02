# GWP-498: repositories without an origin, the card diff from a worktree

## Question

For a repository with no `origin` remote, the runner's tip records (the TipStore in
`apps/runner/src/git/pushable-tips.ts`) are written under one repository key and read under another.
`trustedLocalBase` (`apps/runner/src/git/local-only.ts`) then finds no record of the local base, and the
card diff and diff stats fail with "the diff base X was not found, or its tip is not one this runner made
or recorded". How do we make writes and reads use one key without weakening the check?

## Findings

### Root cause

`ledgerRepoKey` (`apps/runner/src/git/branch-ledger.ts:33`) is the repository key used by the TipStore
(through `repoKeyOf`, `pushable-tips.ts:275`), the branch ledger, branch moves and conflict records:

```ts
const url = (await git(repoPath, ['remote', 'get-url', 'origin']).catch(() => null))?.stdout.trim();
if (url) return normalizeRemoteUrl(url);
return realpathSync(repoPath);   // no origin: the real path OF WHATEVER PATH THE CALLER PASSED
```

With an origin, every clone and every linked worktree gives the same key, because the remote config is
shared. Without one, the key is the caller's own path, so a card worktree gets a different key from its
clone.

Writers and readers use both kinds of path:

| Path passed | Writers | Readers |
|---|---|---|
| clone (`localPath`, `repoPath`) | `seedOnce`/`seedClone` at start, `worktrees.ts` (`created`, the base and card branch), `local-branch.ts`, hygiene (`merged`, `rebased`, `origin-read`, `markTipPushed`), release-* | hygiene, `verdict-head.ts`, release-* |
| worktree (`wt`, `worktree`, `s.worktree.path`) | supervisor (`shift-end`, `verdict`), `rebase.ts`, `sync-main.ts`, `completion.ts` (`rebased`) | **`trustedLocalBase`** (review-refs, card-diff, diffstat, guard GWP-174), `completion.ts`, `rebase.ts`, `sync-main.ts` |

The failing sequence: at start `seedOnce` seeds the clone. `seedClone` keys the `clones` map by
`cloneKey`, which is the common `.git` and so is already worktree-safe, and keys the records by
`repoKeyOf(clone)`, which is the clone path. `trustedLocalBase(worktree, base)` then calls
`knowClone(worktree)`. That does nothing, because `cloneKey(worktree)` equals `cloneKey(clone)` and the
clone is already known. It then calls `latestTip(worktree, refs/heads/base)`, which uses the
**worktree** path as the key, misses, and returns null. The existing test T5c
(`test/review-refs.test.ts:159`) passes only because it runs in the clone itself, not in a linked worktree.

The same split affects other records in no-origin repositories: card-branch tips recorded through the
worktree are not visible to hygiene and `verdict-head`, which read through the clone. Branch moves
(`branch-moves.ts:98/181`) and conflict records (`conflict-record.ts:130/157`) mix paths the same way.
Fixing the key in `ledgerRepoKey` fixes all of them at once.

### How git names the owning clone (checked in a scratch fixture, git 2.4x)

`git rev-parse --path-format=absolute --git-common-dir` from each path shape:

| Path | common dir | `git worktree list` main entry |
|---|---|---|
| `clone` | `clone/.git` | `clone` |
| `clone/sub` (subfolder) | `clone/.git` | `clone` |
| `clone/.git` | `clone/.git` | `clone` |
| `outside-wt` (linked worktree outside the clone) | `clone/.git` | `clone` |
| `clone/.wt/inside` (linked worktree inside) | `clone/.git` | `clone` |
| `bare.git` | `bare.git` | `bare.git` (bare) |
| `bare-wt` (worktree of the bare repo) | `bare.git` | `bare.git` (bare) |

git's own rule for the main worktree, used by `get_main_worktree` and by `git worktree list`, is: the real
path of the common dir with a trailing `/.git` removed. A bare repository is its own common dir. The
runner already uses this rule in `cloneRootOf` (`merge-repo.ts:172`), except that `cloneRootOf` does not
apply `realpath`.

### Compatibility of the existing records

- **Origin repositories**: the origin branch is not touched, so the key stays `normalizeRemoteUrl(origin)`.
  `git remote get-url origin` reads the same shared config from any worktree.
- **No-origin, clone-path records** (seed, created, hygiene): for a normal clone,
  `dirname(realpath(clone/.git)) === realpath(clone)`, and for a bare clone `realpath(bare) === realpath(bare)`.
  The new key is byte-for-byte the old one, so no migration is needed.
- **No-origin, worktree-path records** (shift-end, verdict, rebase, sync-main, completion), written before
  the change: these are keyed by `realpath(worktree)`, and after the change they are no longer looked up.
  Losing them is fail-closed. The record is simply missing, so the tip is refused and nothing is trusted
  wrongly. But a card that is in flight at the upgrade could be refused once, at finalize
  (`completion.ts:297`) or at a rebase (`trustedBefore`), until its next shift end records the tip again.
  The card asks for "tip records written before the change are still found". A small one-time rekey at
  start covers this (section "Design", step 3). It is a migration, not a second lookup path.

### Trust model check

The new key reads the worktree's `.git` pointer, which the old key did not. This is no weaker than
today. `cloneKey` (D2) already trusts the same pointer for the `clones` map and the writer counts. Every
`git()` call refuses a worktree whose `.git` file points somewhere it should not (`gitPointerProblem`,
`harden.ts:125`). The sandboxes protect the `.git` pointer (`protectedGitPaths`). If the pointer is bad,
the git call fails, the helper falls back to the old `realpath(path)` key, the lookup misses, and the base
is refused: fail closed.

`trustedLocalBase` itself does not change: the local tip must still equal the latest record, so an
unrecorded base still returns null and the error text stays the same.

## Options compared

| Option | Verdict |
|---|---|
| A. Resolve to the owning clone inside `ledgerRepoKey` (no-origin branch only) | **Chosen.** One key for every caller (TipStore, branch ledger, moves, conflict records). The key is identical to today's for clone paths, and the origin path is untouched. |
| B. Change only `repoKeyOf` in pushable-tips | The TipStore is fixed, but branch moves and conflict records stay split. `LedgerEntry.repo` and the tip keys diverge. The card brief asks to keep them consistent. |
| C. Make the callers pass the clone (`cloneRootOf(wt)`) | About 35 call sites, easy to miss one again. Rejected by the card. |
| D. Fallback lookup (worktree key, then clone key) in `latestTip` | Forbidden by the card ("no fallback lookup that tries several paths"), and two keys can disagree. |
| E. Key by `cloneKey` (the common `.git` path) | Changes the key of every existing no-origin record (`/x/repo/.git` instead of `/x/repo`). It would need a migration of every record for no gain. |

## Design

### 1. `apps/runner/src/git/branch-ledger.ts`

Add a helper. Keep it in this file: `pushable-tips.ts` and `merge-repo.ts` already import from here or
from each other, and importing `cloneRootOf` from `merge-repo.ts` would make the cycle
branch-ledger → merge-repo → pushable-tips → branch-ledger.

```ts
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

/**
 * The main folder of the clone `path` belongs to (a clone, a subfolder, its `.git`, or a linked worktree, also one
 * outside the clone): git's own rule, the real path of the common `.git` without a trailing `/.git`; a bare clone is
 * its common dir. Null when git cannot tell (not a repository, a refused `.git` pointer).
 */
export async function clonePathOf(path: string): Promise<string | null> {
  const r = await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => null);
  const out = r && r.exitCode === 0 ? r.stdout.trim() : '';
  if (!out) return null;
  let abs = isAbsolute(out) ? out : resolve(path, out);
  try {
    abs = realpathSync(abs);
  } catch {}
  return basename(abs) === '.git' ? dirname(abs) : abs;
}

/** The ledger key of a clone: its origin, normalized, else the real path of its main folder (the same from any worktree). */
export async function ledgerRepoKey(repoPath: string): Promise<string> {
  const url = (await git(repoPath, ['remote', 'get-url', 'origin']).catch(() => null))?.stdout.trim();
  if (url) return normalizeRemoteUrl(url);
  const clone = await clonePathOf(repoPath);
  if (clone) return clone;
  try {
    return realpathSync(repoPath);
  } catch {
    return repoPath;
  }
}
```

The `realpath` step is required, because the old key was `realpathSync(clonePath)`: a symlinked clone
path, or `/tmp` versus `/private/tmp` on macOS, must give the same string.

Update the comments: `LedgerEntry.repo` (line 21: "or the real path of the clone's main folder when it
has no origin, the same from every worktree of it") and the `ledgerRepoKey` doc (line 32). In
`pushable-tips.ts`, update the `repoKeyOf` comment (line 274: "its origin, or its main folder without
one") and the `TipRecord.repo` comment (line 62).

### 2. `apps/runner/src/git/pushable-tips.ts`: no change to the read or write paths

`repoKeyOf`, `recordTip`, `markTipPushed`, `dropTip`, `latestTip` and `seedClone` all pick up the new key.
`cloneKey` and the `clones` map stay as they are.

### 3. One-time rekey of worktree-keyed records (pushable-tips.ts + runner.ts)

Add to `TipStore` a method that merges keys and keeps the newest record per `(repo, ref)`:

```ts
/** Records keyed `from` move to `to`; where both have `ref`, the newer record (by `at`) stays. */
merge(from: string, to: string): void {
  if (from === to) return;
  this.update((d) => {
    const newest = new Map<string, TipRecord>();
    const rest: TipRecord[] = [];
    for (const r of d.records) {
      if (r.repo !== from && r.repo !== to) { rest.push(r); continue; }
      const moved = { ...r, repo: to };
      const had = newest.get(r.ref);
      if (!had || had.at < moved.at) newest.set(r.ref, moved);
    }
    d.records = [...rest, ...newest.values()];
  });
}
```

Add an exported function, called once at start in `runner.ts` inside the existing `if (store)` block,
before `seedOnce` (around line 2429):

```ts
/**
 * GWP-498: before, a clone without an origin had its records keyed by whichever path the caller passed, so tips
 * recorded through a card worktree sit under the worktree's path. Moves them to the clone's key. Only keys that are an
 * existing linked worktree of a clone without an origin move; anything else (an origin key, a gone worktree) stays.
 */
export async function rekeyWorktreeRecords(store: TipStore, log?: (m: string) => void): Promise<void>
```

The rule for each distinct `record.repo` value `k`:

- `isAbsolute(k)` and `existsSync(k)`;
- `k` is a linked worktree: `git rev-parse --path-format=absolute --git-dir` differs from `--git-common-dir`;
- `k` has no origin, and `ledgerRepoKey(k)` is a path that differs from `k`;
- then `store.merge(k, newKey)`.

Never throws. A damaged store is caught and logged; it fails closed elsewhere. The rekey is idempotent
and cheap, with a few git calls per distinct worktree key, so it may run on every start; no marker is
needed. It must not touch a key that is a normalized local origin path such as `/srv/bare`: that path
is not an existing linked worktree, so the second condition excludes it.

The branch ledger, branch moves and conflict records are **not** migrated. For a no-origin repository
the branch ledger only gates deleting branches on origin, and there is none. A lost branch move or
conflict record only makes the guard or the conflict flow fall back to its fail-closed path once. Say
this in the handoff.

### 4. Callers

There are no signature changes, and every caller listed on the card keeps working. Their keys change only
for no-origin repositories called through a worktree or a subfolder, and in that case the new key is the
key the clone path already had.

## Risks

- A caller that passed a **subfolder** of a no-origin clone used to get its own key; now it gets the
  clone's key. No caller does this today; all pass a clone or a worktree root.
- **`--separate-git-dir` clones without an origin**: the common dir is not `…/.git`, so the key becomes the
  git dir instead of the work tree. Old records would be orphaned, which is fail-closed. The runner never
  makes such clones (grep finds none), so this is accepted.
- **Cost**: one extra `git rev-parse` per key lookup, for no-origin repositories only.

## Acceptance criteria → design → tests

All tests are in apps/runner (vitest). The fixture uses `makeRepo()`, then `git remote remove origin`,
then `git worktree add <root>/wt-outside -b aom/C-1` (a path outside the clone). Put them in
`test/repo-key.test.ts` (new) and extend `test/review-refs.test.ts`. The global TipStore comes from
`test/setup-git.ts`; use a fresh `TipStore.forRoot(tmp())` with `setTipStore` per test where the test
needs isolation, and restore it afterwards, as `pushable-tips.test.ts` does.

| AC | Design | Test |
|---|---|---|
| Diff and diff stats from the worktree of a no-origin repository | step 1 (`ledgerRepoKey` → `clonePathOf`) | `review-refs.test.ts` T5d: `knowClone(clone)` (as `seedOnce` does), then `computeCardDiff(worktree, 'work')` gives `diff.base === 'work'` and `refs.baseFrom === 'recorded'`, and `computeDiffStats({worktree})` resolves |
| Same key from the clone and from any linked worktree | step 1 | `repo-key.test.ts`: `ledgerRepoKey(clone) === ledgerRepoKey(wtOutside) === ledgerRepoKey(wtInside) === ledgerRepoKey(join(clone,'.git')) === realpathSync(clone)`, plus a symlinked clone path. Bare repository without an origin and its worktree: both give `realpathSync(bare)` |
| Recorded through the clone, found through the worktree, and the reverse | steps 1 and 2 | `recordTip(clone, refs/heads/work, sha, 'created')`, then `latestTip(wt)` and `trustedLocalBase(wt,'work')` give `sha`; `recordTip(wt, …)`, then `latestTip(clone)` |
| Origin repositories: same key as before | origin branch untouched | `ledgerRepoKey(clone)` and `ledgerRepoKey(worktree)` with an origin both equal `repo.remoteNormalized`; the existing T1–T9 in `review-refs.test.ts` stay green |
| An unrecorded base is still refused, with the same error | `trustedLocalBase` unchanged | T5d continued: a hand commit on the local `work` means `trustedLocalBase(wt,'work') === null`, and `computeCardDiff(wt,'work')` rejects with `DiffBaseError` and the message `/not one this runner made or recorded/` |
| Records written before the change are still found | the key is equal to the old one (step 1) and the rekey (step 3) | (a) write the store JSON by hand with `repo: realpathSync(clone)`, then `latestTip(wt)` finds it; (b) a record with `repo: realpathSync(wt)`, then `rekeyWorktreeRecords` makes `latestTip(wt)` and `latestTip(clone)` find it; where a clone-keyed record of the same ref exists, the newer `at` wins; an origin-URL key, a missing path and a `/srv/bare`-like key are left untouched |
| Typecheck and the unit suite | — | `pnpm --filter ./apps/runner typecheck` and the apps/runner vitest unit suite |

Also run the existing suites that depend on these keys: `pushable-tips.test.ts`,
`guard-runner-moves.test.ts`, `readonly-roles-guard.test.ts`, `readonly-repo-guard-supervisor.test.ts`
and `card-diff.test.ts`.
