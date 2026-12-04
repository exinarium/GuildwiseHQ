# GWP-68: run the release decisions (docs-prep analyse, release PR ahead-count, tag read) in the private merge repository

D1 follow-up, backlog item 6. Follows the GWP-12 design (`GWP-12-d1-part-1-...md`, section 4.1, the merge repository helpers). The sibling card GWP-67 (review diff scoping, `diffstat.ts`, `card-diff.ts`) is out of scope here.

## 1. The question

D1 moved every runner merge and push into the runner-private merge repository (`<dataDir>/merge/<key>.git`). Three read-only release decisions still read the shared clone, whose refs, tags and objects agent sessions can write:

1. the docs-prep **analyse** summary (commit list, areas, range base and the last release tag);
2. the release PR **ahead-count** and its "nothing to do" answer;
3. the **local tag** passed to `decideTag` when publishing.

How do we run all three in the private repository, against refs that come from origin, fail closed when something is missing, and add no network round trip?

## 2. Findings (code as of fc34815a)

### 2.1 Docs-prep analyse (`release-docs-prep.ts:215-332`)

`runLocked(input, mr)` already holds the private repository, and `prelude` already fetched the release branch into it and read its tip from ls-remote (`originTipIn`). `analyse(input, a, tip)` does not get `mr`. It runs everything else on `repoPath` (the shared clone):

| Line | Call | Exposure |
|---|---|---|
| 222 | `fetch origin <main>` (clone) | network; fills the clone only |
| 223-229 | `fetch origin refs/tags/*:refs/tags/*` (clone, not forced) | a forged or moved local tag survives ("would clobber" is ignored) |
| 231-234 | `for-each-ref` / `update-ref -d refs/guildwise/docs-prep/*` (clone) | housekeeping of the clone's kept refs, not a decision (see 4.2) |
| 236 | `ruleBTip(clone, main) ?? revParse(clone, main)` | `ruleBTip` needs the commit in the clone; when ls-remote fails or the commit is not there it **falls back to the local `main` branch** |
| 238 | `lastReleaseTagAt(clone, tip, mainSha)` | reads `git tag --list`, `tag --merged`, `refs/tags/*`, parents and `log --grep` in the clone: a forged tag `v9.9.9` on the tip makes the range empty |
| 242, 252-266, 283 | `merge-base`, `rev-list --count`, `log`, `log --merges`, `diff --name-status` (clone) | a forged commit object (same id, other content) changes subjects, authors, card keys, areas and counts |

### 2.2 Release PR (`release-pr.ts:59-158`)

| Line | Call | Exposure |
|---|---|---|
| 76-77 | `fetch origin <base>`, `fetch origin <head>` (clone) | network |
| 78-79 | `baseRef = refs/remotes/origin/<base>` if it exists, **else the local `<base>`** (clone) | a ref moved between the fetch and the read, or a local-only base, steers the count |
| 84 | `originTip(clone, head)` (ls-remote) | trusted (Rule B) |
| 92-125 | `localHead` from the clone, Rule A (`ruleA`), then `ingest` + `pushFrom` in the private repository | the push path, guarded by Rule A (only a tip this runner made or recorded). Not changed by this card. |
| 126-127 | `rev-list --count <baseRef>..<headRef>` (clone) | forged refs **or** a forged commit object (other parents) change the count; `0` means "nothing to do" and no PR |

### 2.3 Tag read for `decideTag`

The card points at `release-pr.ts:127`. That is wrong (the planner flagged it too): the tag is read in `release-publish.ts:181-183` (`publishLocked`):

```ts
const localRaw = await git(repoPath, ['rev-parse', '-q', '--verify', `refs/tags/${p.tag}^{commit}`]);
const decision = decideTag({ tag: p.tag, target, remote: remoteSha, local: localSha });
```

`remote` comes from `ls-remote --tags origin` (trusted). `local` matters only when origin does not have the tag. Exposure:

- a forged `refs/tags/<tag>` in the clone at another commit makes `decideTag` **refuse** ("exists locally ... remove the local tag"): the release is blocked;
- a forged annotated tag **at the target** makes it `push`. Lines 251-257 then read that tag object from the clone, ingest it (re-hashed, so the object is what the clone holds) and **push it to origin**. The release tag on origin then carries a tagger, message or signature the runner never made. This is the most serious of the three.

The `create` path already makes the tag in the private repository, then brings it back and creates the clone's ref by compare-and-swap (`casCreateRef`). If the clone already has a tag of that name, the step fails before the push.

### 2.4 What the private repository already has

- Its `origin` is the clone's remote URL. `remote add` sets the default fetch refspec. `fetchOrigin(mr, refspecs, a)` runs `fetch --no-tags origin <refspecs>`.
- `release-ship.ts:130` already fetches tags into it: `fetchOrigin(mr, [wb, 'refs/tags/*:refs/tags/*'], a)`. So the precedent exists, and publish's `create` adds runner-made tags there. Today nothing else writes `refs/tags` in it.
- Helpers: `gitIn`, `originTipInOrWhy` (sha, `missing`, or `error`), `originTipStrictIn` (throws `GitError` like `originTip`), `revParseIn`, `hasCommitIn`, `isAncestorIn`.
- `gitIn`'s `opts` type is `{ env?, timeoutMs? }`. `fileAt` in `release-facts.ts` needs `keepFinalNewline`.

### 2.5 The release-facts helpers

`releasePointOf`, `releaseTagsAt`, `lastReleaseTagAt`, `componentFactsAt`, `fileAt` and `laterParents` take a path. They also call `revParse(path, ...)` and `isAncestor(path, ...)` (`merged.ts`). Their callers:

- `release-docs-prep.ts:238` (this card);
- `readReleaseFacts` (`release-facts.ts:190`), on the clone;
- `release-ship.ts:274` (`componentFactsAt(wt, ...)`), a private worktree, so it reads the private repository already;
- `classifyPointer` (`release-facts.ts:364`), the pointed repository's own clone.

## 3. Options

| | A. A read target in release-facts (`string | MergeRepo`) (**recommended**) | B. Run analyse in a private worktree (`withPrivateWorktree`) and pass its path | C. Copy the helpers into a private-only variant |
|---|---|---|---|
| Change size | small: one type, three small local helpers | an extra worktree (checkout of the tip) per analyse, for reads only | duplicated tag rules: two copies drift |
| Reads | private refs, tags and objects | the same (a worktree of the private repository) | the same |
| Other callers | unchanged (a string still works) | unchanged | unchanged |
| Cost | none | a checkout of the whole tree (LFS skipped) per analyse | maintenance |

A is the smallest change that puts every read in the private repository. B works but checks out a tree just to run `git log`. C duplicates the one tag rule that the release facts, Release prep and ship must share.

For the tag source, the choice is between (i) the private repository's `refs/tags/<tag>` and (ii) origin only (`local: null` always). (ii) would break the documented Retry: the tag is made and its push is rejected, then Retry pushes the same tag (`release-publish.test.ts:197`). (i) keeps that, because the tag object was made in the private repository. **Choose (i).**

## 4. Design

### 4.1 `merge-repo.ts`: widen `gitIn`'s options (one line)

```ts
export function gitIn(mr: MergeRepo, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  return git(mr.path, args, { ...opts, env: { ...opts.env, GIT_DIR: mr.path } });
}
```

Import `type GitOptions` from `./git.ts`. Nothing else changes in this file. GWP-67 adds `originBaseAndHeadIn` to this file. This card does not need that helper and adds none, so the two cards only meet at this one line.

### 4.2 `release-facts.ts`: a read target

```ts
import { gitIn, type MergeRepo, revParseIn, isAncestorIn } from './merge-repo.ts';

/** Where the release reads run: a clone or worktree path, or the runner's private merge repository. */
export type ReadTarget = string | MergeRepo;
const gitAt = (t: ReadTarget, args: string[], opts: GitOptions = {}) =>
  typeof t === 'string' ? git(t, args, opts) : gitIn(t, args, opts);
const revParseAt = (t: ReadTarget, ref: string) => (typeof t === 'string' ? revParse(t, ref) : revParseIn(t, ref));
const isAncestorAt = (t: ReadTarget, a: string, b: string) =>
  typeof t === 'string' ? isAncestor(t, a, b) : isAncestorIn(t, a, b);
```

Change the first parameter of `laterParents`, `releasePointOf`, `fileAt`, `componentFactsAt`, `releaseTagsAt` and `lastReleaseTagAt` from `repoPath: string` to `at: ReadTarget`. Replace every `git(repoPath, …)`, `revParse(repoPath, …)` and `isAncestor(repoPath, …)` inside them with the `…At` forms. The logic does not change. Existing callers pass strings and compile unchanged. `readReleaseFacts` and `classifyPointer` are **not** changed (see 7).

There is no import cycle: `merge-repo.ts` does not import `release-facts.ts`. (`release-facts.ts` → `release-pr.ts` → `merge-repo.ts` already exists.)

### 4.3 `release-docs-prep.ts`: analyse in the private repository

`runLocked`: `if (p.step === 'analyse') return analyse(input, mr, a, tip);`

```ts
async function analyse(input, mr: MergeRepo, a: Auth, tip: string): Promise<ReleaseDocsPrepResult> {
  const { payload: p, repoPath } = input;
  const main = p.mainBranch;
  // D1: origin's main and tags come into the runner's private repository; every read below runs there
  const fetchedMain = main ? await fetchOrigin(mr, [main], a) : undefined;
  // forced: the private repository mirrors origin's tags (only runner fetches and runner-made tags write them)
  const tags = await fetchOrigin(mr, ['+refs/tags/*:refs/tags/*'], a);
  if (tags.exitCode !== 0)
    return failed(`could not fetch the tags of origin: ${(tags.stderr || tags.stdout).trim()}`);

  // Kept refs of an earlier run (a failed one) are of no use to this one. (unchanged: they live in the clone, Rule C)
  …for-each-ref / update-ref -d on repoPath, as today…

  let mainSha: string | null = null;
  if (main) {
    const t = await originTipInOrWhy(mr, main, a, fetchedMain);
    if ('error' in t) return failed(`cannot find where '${p.releaseBranch}' starts: ${t.error}`);
    mainSha = 'sha' in t ? t.sha : null; // missing on origin: as if no main branch were set
  }
  const last = await lastReleaseTagAt(mr, tip, mainSha);
  … merge-base, rev-list --count, log, log --merges, diff --name-status: gitIn(mr, …) instead of git(repoPath, …) …
  // summary.repoName stays basename(repoPath)
}
```

Notes:

- **Network:** 2 fetches + 1 ls-remote, the same count as today (two clone fetches + the ls-remote in `ruleBTip`). They now go to the private repository. The clone is no longer fetched by analyse. Nothing in the analyse result read it.
- **Fail closed (Req. 4):** there is no fallback to `revParse(clone, main)`. If origin cannot be asked, or main's tip cannot be fetched, the run fails with the existing "cannot find where … starts" wording plus the cause. If origin has no `main`, the run continues without main (as with no main branch set). It then fails with the existing error when no tag is merged into the tip.
- The tag fetch is forced (`+`), so the only way it fails is that origin cannot be read. Then we fail closed rather than use tags of unknown age. A clobber rejection no longer leaves a moved tag behind.
- **Kept refs stay in the clone.** The brief suggested moving the `refs/guildwise/docs-prep` clean-up. It is clone housekeeping: those refs live in the clone by design (Rule C: `keep` / `keptRef` with `recordTip`). They are not an input to the summary. Moving them would break the later steps.
- Remove the now-unused imports (`ruleBTip`, and `revParse` if nothing else in the file uses it; `commitPush` still uses `revParse`). Add `originTipInOrWhy` to the merge-repo import.

### 4.4 `release-pr.ts`: ahead-count in the private repository

Replace lines 76-127 with one `withMergeRepo` block. The push branch inside it stays as it is. Only the outer `withMergeRepo` moves up. `withRepoLock` is re-entrant, but do not nest `withMergeRepo`. `pr.create` (forge API) stays **outside** the lock, as today.

```ts
const decided = await withMergeRepo(repoPath, async (mr): Promise<{ result: RepoOpenPrResult } | { ahead: string }> => {
  // gate-fixes-2 Rule B / D1: origin's tips from ls-remote, their commits fetched into the private repository
  let remoteHead: string | null;
  try {
    remoteHead = await originTipStrictIn(mr, head, a);
  } catch (err) {
    return { result: { ok: false, base, error: `origin could not be asked about '${head}': ${errMsg(err).slice(0, 300)}` } };
  }
  const fetched = await fetchOrigin(mr, remoteHead ? [base, head] : [base], a);
  const b = await originTipInOrWhy(mr, base, a, fetched);
  if ('missing' in b) return { result: { ok: false, base, error: `the main branch '${base}' does not exist in this repository` } };
  if ('error' in b) return { result: { ok: false, base, error: b.error } };
  if (remoteHead && !(await hasCommitIn(mr, remoteHead)))
    return { result: { ok: false, base, error: `origin's '${head}' could not be fetched into the runner's merge repository` } };
  const localHead = remoteHead ? null : await revParse(repoPath, `refs/heads/${head}`);
  if (!remoteHead && !localHead) return { result: { ok: false, base, error: `the working branch '${head}' does not exist yet. …` } };
  if (!remoteHead && localHead) {
    … Rule A + ingest + pushFrom exactly as today (it already runs on `mr`) …
  }
  const headSha = (remoteHead ?? localHead) as string; // a commit in the private repository (fetched, or ingested by sha)
  const r = await gitIn(mr, ['rev-list', '--count', `${b.sha}..${headSha}`]);
  if (r.exitCode !== 0) return { result: { ok: false, base, error: `could not compare '${head}' with '${base}': ${r.stderr.trim().slice(0, 300)}` } };
  return { ahead: r.stdout.trim() };
});
if ('result' in decided) return decided.result;
if (decided.ahead === '0') return { ok: true, base, nothingToDo: true, notice: … };
… pr.create as today …
```

- **Network:** ls-remote head + one fetch + ls-remote base = 3, the same count as today (2 fetches + ls-remote head). Order matters: if `head` were in the fetch while origin lacks it, the whole fetch would fail. That is why we ask about the head first.
- **The local head (Rule A) stays.** The brief says to remove "the local-head fallback". It is the release PR's push of a working branch that exists only locally. Rule A gates it (only a tip this runner made or recorded), and the commit enters the private repository only through `ingest` (re-hashed). The card's constraints keep the push path unchanged. The ahead-count then runs on that ingested sha in the private repository. The clone's `refs/heads/<head>` is read only when origin has no such branch, as today.
- The `?? head` name fallback (line 126) goes: it was unreachable, and it is a ref name, not a sha.
- `resolveReleaseBase` is unchanged (it is shared with publish and facts). It asks origin first (`ls-remote --symref`). Only when origin cannot be asked does it fall back to the clone's `origin/HEAD`, and in that case the next ls-remote here fails too, so the run still fails closed. See 7.

### 4.5 `release-publish.ts`: the tag from the private repository

```ts
// the local tag: the one this runner made in its private repository (an earlier attempt), never the shared clone's
const localSha = await revParseIn(mr, `refs/tags/${p.tag}`);
const decision = decideTag({ tag: p.tag, target, remote: remoteSha, local: localSha });
```

- **`push`:** `tagSha = (await gitIn(mr, ['rev-parse', '-q', '--verify', `refs/tags/${p.tag}`])).stdout.trim()`. No clone read and no `ingest` (lines 252-256 go). The B4 check (it peels to `target`), `recordTip`, then `pushFrom` follow as today.
- **`create`:** as today (made in the private repository, `update-ref -d` first: still harmless, update the comment). The **clone mirror becomes best effort**: run `bringBack` + `casCreateRef(repoPath, refs/tags/<tag>, …)` and ignore a failure. The push is from the private repository and does not depend on the clone. Without this change, a forged clone tag would still block every release at "the local tag … could not be created" even though `decideTag` is no longer fooled. Keep the mirror where it is (before the push), so a failed push leaves the tag in both places, as today.
- `decideTag` (`packages/shared/src/release/publish.ts`) is not touched.
- The `ls-remote --tags` at lines 169-173 and 326 runs `git(repoPath, …)`. That talks to origin with the clone's remote URL and is trusted. Leave it.

### 4.6 Data model, API, protocol

No changes. No new payload fields, no new result fields, no migration.

## 5. Behaviour changes for honest releases (Req. 5, AC 5)

| # | Where | Before | After | Test |
|---|---|---|---|---|
| H1 | analyse | A release tag only in the clone (made by hand, never pushed) could become the range base | Only origin's tags and tags this runner made count | T1d |
| H2 | analyse | If origin had no `main` (or could not be asked), the local `main` branch was the fallback | No main if origin lacks it (the existing "cannot find where … starts" error when no tag fits). If origin cannot be asked, analyse fails closed with the cause | T4a |
| H3 | analyse | A failed tag fetch was ignored. A tag origin moved stayed at its old place locally | The tag fetch is forced into the private repository. If it fails, analyse fails closed ("could not fetch the tags of origin") | T4b |
| H4 | analyse | Fetched `main` and tags into the clone | Does not fetch the clone (the same network count, but into the private repository) | n/a (T1 checks the result) |
| H5 | release PR | A main branch only in the clone (not on origin) was counted against | `the main branch 'X' does not exist in this repository` (the forge could not have opened that PR anyway) | T4c |
| H6 | release PR | A failed `rev-list` gave `''`, so a PR was opened | It fails with "could not compare" | covered by code review; there is no honest way to trigger it |
| H7 | publish | A tag made by hand in the clone at the target was pushed as the release tag; at another commit it blocked the release | It is ignored. The runner creates its own annotated tag and pushes it. The clone keeps its hand-made tag (the mirror is best effort) | T3c |

None of these changes what a normal release shows: a release whose tags are all on origin, with `main` on origin and no hand-made local tags. T1, T2 and T3 check that the honest baseline is unchanged.

## 6. Tests

New file `apps/runner/test/release-private-reads.test.ts` (or add `describe` blocks to the three existing files; the builder chooses). Use `makeRepo()` from `helpers.ts`. The private repository root comes from the per-file test setup, as in `release-docs-prep.test.ts`.

**Forging helper:** generalise `forgeBlob` in `helpers.ts` into `forgeObject(clone, id, type, content)` (keep `forgeBlob` as a wrapper). A forged commit is the real commit's text with another subject (or another parent line), written as a loose object under the real id. Commits made in the test clone and pushed stay loose there.

**Race seam:** the old code fetched the clone right before it read, which overwrote a forged `refs/remotes/origin/*`. To show the old weakness, forge in a `setGitAfterHook` callback after the clone's `fetch` (as the gate-fixes-2 race tests do), and also before the call. The new code must ignore both.

| # | Test | Assert |
|---|---|---|
| T1a | analyse, forged commit object: rewrite the clone's copy of the `docs: guide` commit (subject `docs: forged`, and a forged author) | `summary` deep-equals the honest run (run it first, on an untouched copy of the same setup, or compute it before forging). `commits[].subject` holds `docs: guide` |
| T1b | analyse, forged tag: `git tag v9.9.9 <tip>` and `git tag -f v1.3.0 <tip>` in the clone (not pushed) | `baseTag === 'v1.3.0'`, `baseSha` and `summary` equal the honest run |
| T1c | analyse, forged branch refs: clone `refs/heads/main` and `refs/remotes/origin/main` moved to the tip (before the call and in the after-hook) | the summary equals the honest run |
| T1d (H1) | analyse, honest hand-made local tag `v1.3.5` on a release commit in the clone only | `baseTag === 'v1.3.0'` (origin's). Name it as the documented change |
| T2a | release PR, forged `refs/remotes/origin/main` = develop's tip (before + after-hook) | `nothingToDo` is not set and `pr.create` is called once, as in the honest run |
| T2b | release PR, forged commit object: the clone's copy of develop's tip rewritten with `main`'s tip as its only parent | the same result as honest |
| T2c | release PR, honest "nothing new" (`develop == main` on origin), with forged clone refs that would make it look ahead | `nothingToDo: true`, `pr.create` not called |
| T3a | publish, forged clone tag `v1.4.0` **at the target** with tagger `Mallory <m@evil.test>` | `r.tag.state === 'created'`. Origin's `v1.4.0` tagger is `Release Owner <owner@example.test>` and its message is the title (the forged object never reaches origin) |
| T3b | publish, forged clone tag `v1.4.0` at `main~1` | `ok: true`, `tag.state: 'created'` at the target. Today this refuses. The decision input is `local: null`, as in the honest run |
| T3c (H7) | publish, honest hand-made clone tag at the target | the runner's tag is pushed, and the clone still has its own tag object (best-effort mirror) |
| T3d | `decideTag` input: wrap the real `decideTag` with `vi.mock('@aom/shared', async (orig) => ({ ...(await orig()), decideTag: vi.fn((await orig()).decideTag) }))` | for T3a and T3b, the call args equal the honest run's `{ tag, target, remote: null, local: null }` |
| T4a (H2, fail closed) | analyse with `mainBranch: 'nope'`: `nope` exists only in the clone (local and as a forged `origin/nope`), the setup has no tag | `state: 'failed'`, error contains `cannot find where 'release/1.4.0' starts` |
| T4b (H3, fail closed) | analyse where the tag fetch fails: in a `setGitAfterHook` callback on the private `fetch` of `main` (the one before the tag fetch, with `cwd === mr.path`), point the private repository's origin URL at a missing path (`git --git-dir <mr> remote set-url origin <missing>`), so the following tag fetch fails | `state: 'failed'`, `could not fetch the tags of origin`, and no summary |
| T4c (H5, fail closed) | release PR with `base: 'release'` that exists only in the clone (local + forged `refs/remotes/origin/release`) | `ok: false`, `the main branch 'release' does not exist in this repository`, `pr.create` not called |
| T4d (fail closed, tag) | publish where the private repository already has `refs/tags/v1.4.0` at `main~1` (make it with `withMergeRepo(clone, mr => gitIn(mr, ['tag', 'v1.4.0', sha]))`) and the clone has an honest tag at the target | `failedStep: 'tag'`, the existing "exists locally … A tag is never moved" message. Proves the clone is not the source |
| T5 | `lastReleaseTagAt(mr, tip, mainSha)` direct unit test (there was none): origin with `v1.3.0`, `v1.4.0` on a main merge commit, and a forged clone tag | it returns the origin-based tag. With a string target it still behaves as before |

Also run these existing files one by one (unit only, with a hang limit): `release-pr`, `release-docs-prep`, `release-facts`, `release-publish`, `release-ship`, `merge-repo`, `merge-repo-paths`, `runs-sandbox-docs-prep`, `release-docs-prep-sealed`, and the shared `decideTag` tests (`packages/shared`, `publish`). They must pass unchanged. In particular, `release-publish.test.ts:197` (Retry pushes the tag made on the first attempt, now read from the private repository) and `release-docs-prep.test.ts:285` (a tag on main).

## 7. Out of scope (backlog suggestion)

These still read the shared clone for a release decision. They are not named by the card. I will raise them as one backlog suggestion:

- `readReleaseFacts` (`release-facts.ts:190-265`): ahead, last tag, commits, components and changelog for the release proposal, all read from the clone (including a `refs/remotes/origin/<head>` and local-branch fallback). With `ReadTarget` from 4.2 the follow-up is mostly mechanical. `submodulesField` / `readSubmodules` also need a target.
- `release-ship.ts:181`: `revParse(clone, refs/tags/<tag>)`. A forged clone tag can only refuse the ship (fail closed, a denial of service), not change it.
- `resolveReleaseBase` → `resolveDefaultBranch`: if `ls-remote --symref` fails, it falls back to the clone's `origin/HEAD` and its branch names. Every path in this card then fails closed on the next ls-remote, but GWP-67's `originBaseAndHeadIn` could later replace it.

## 8. Risks

- **Shared `refs/tags` in the private repository.** Ship (not forced), analyse (forced) and publish (`create`) all write it. Forcing only ever makes it match origin. A runner-made tag whose push failed stays until origin has a tag of that name, so the Retry still works. Nothing in the private repository pushes `refs/tags/*` in bulk: publish pushes one tag by sha.
- **Lock time:** `openReleasePr` now holds the clone lock for ls-remote + fetch + ls-remote (today only for the push). These are seconds, and the forge call stays outside the lock.
- **The size of the first tag fetch:** a new private repository fetches all of origin's tags once. Ship already does this.
- **GWP-67 overlap:** only the `gitIn` options line in `merge-repo.ts`. Either merge order works.
- **Size:** about 120 lines of product code across 4 modules, plus about 250 lines of tests. Recorded as large.

## 9. Acceptance criteria → design

| AC | Design | Tests |
|---|---|---|
| A forged commit, ref or tag in the clone does not change the analyse summary | 4.2 + 4.3: every read via `gitIn(mr)` / `ReadTarget = mr`; main and tags from origin | T1a-c, T5 |
| A forged branch ref or commit does not change the ahead-count or "nothing to do" | 4.4: base and head from ls-remote, fetched into `mr`; `rev-list` in `mr` | T2a-c |
| A forged or moved clone tag does not change the `decideTag` input or result | 4.5: `local` from `revParseIn(mr)`; `push` reads the tag from `mr`; clone mirror best effort | T3a-b, T3d |
| A missing ref or tag in the private repository fails closed with the existing error, without reading the clone | 4.3 (main: existing wording + cause; tags: fail if the fetch fails), 4.4 (existing "does not exist" error), 4.5 (existing refuse) | T4a-d |
| Honest changes are explained and tested | section 5 | T1d, T3c, T4a-c |
| Existing release-pr, docs-prep, release-facts and publish tests pass | signatures stay compatible (`string` is still a `ReadTarget`), the Retry path is kept | section 6 list |
