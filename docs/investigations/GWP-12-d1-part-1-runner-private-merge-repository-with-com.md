# D1 part 1: a runner-private merge repository for completion, sync-main and release land

Status: design, ready to build. Part 1 of 3 (part 2: rebases and the review diff; part 3: the remaining pushes).

## 1. The question

Every writer session (card shifts, boxes) can write the shared clone's object store (`<common>/objects`). Git does not
re-hash an object on a normal read. So a writer can put an object under one of origin's ids (same sha, other content),
or add `objects/info/alternates`. The runner then reads that content when it merges in a worktree of the shared clone,
writes a valid new tree that contains it, and pushes that tree to origin with no review. The current rule ("the runner
pushes and merges only tips it made or recorded") pins shas, not content. D1 is the known gap that remains.

This part moves the three main runner merges (completion, sync-main, release land) into one bare repository per clone
that only the runner writes. Objects get into that repository only through `upload-pack`/`index-pack` (from origin, or
from the shared clone), so every object id in it is the hash of its content.

## 2. Findings

### 2.1 Where the runner merges today

| Path | File and function | What it merges | Where | What it pushes or moves |
|---|---|---|---|---|
| Completion (merge) | `completion.ts` `mergeLocked` | origin base tip + recorded card sha | throwaway worktree of the shared clone (`withIntegrationWorktree`), `git merge --no-ff` | push `M:refs/heads/<base>`, then `advanceLocalBranch` (local base, ff or `update-ref` CAS) |
| Completion (already landed) | `alreadyLanded`, `mergeLocked` | is-ancestor checks | shared clone | nothing |
| Completion (pr / protected) | `pushBranch` from `openChangePath`, `viaChange` | nothing (pushes the card sha) | card worktree | push `<sha>:refs/heads/<prefix/ticket>` |
| Sync main into working | `sync-main.ts` `syncMainIntoWorking`, `pushWorking` | origin main tip + origin working tip | throwaway worktree of the shared clone | push `M:refs/heads/<working>`, no local ref moved |
| Sync main into card | `sync-main.ts` `mergeMainIntoCard` | origin main tip into the card head | the card worktree itself (`moveBranchAt`: detached, then CAS) | card branch moved by CAS; nothing pushed |
| Release land | `release-publish.ts` `landByMerge` | origin base tip + release commit R | throwaway worktree of the shared clone | push `M:refs/heads/<base>`, no local ref moved (the tag step after it needs M in the shared clone) |

All of them read trees and blobs from the shared store. `GIT_HARDEN_ARGS`/`GIT_HARDEN_ENV` (harden.ts) already turn off
hooks, replace refs, grafts and the commit graph, and `commonDirFence` denies `objects/info/alternates` to writers. None of
that stops a swapped object file.

### 2.2 Experiments (git 2.53, run in a scratch directory)

1. **The attack is real.** Overwrite the loose object file of origin's root tree in a clone with other content. A
   `git merge` of origin main in a worktree of that clone uses the forged tree (here: `CONFLICT (file/directory)` because
   the forged tree has a file where the real one has a directory; with a forged tree of "real entries plus `evil.txt`"
   the merge commits `evil.txt`). Git prefers a packed copy over a loose one, so a test must forge an object that exists
   only loose (an object the shared clone wrote itself, for example by a local commit that was then pushed).
2. **Ingest through upload-pack ignores the forged object.** A bare repository that fetched origin first, then
   `git fetch <shared clone> <card sha>`, has origin's real root tree under that id. Negotiation says "have origin's
   commit", so upload-pack does not even send it. If a forged object is sent anyway, index-pack names it by the hash of
   its content (a different id) and it stays unreferenced. A repository with nothing yet that fetches straight from the
   tampered clone fails (`aborting due to possible repository corruption`), so the failure is closed.
3. **Alternates in the shared clone have no effect.** The same fetch with `objects/info/alternates` in the shared clone
   worked and gave the same result. The private repository's `objects/info/` stays empty.
4. **Fetch by sha from a local path works** with protocol v2, also for a commit no ref points at.
5. **`merge-tree --write-tree` plus `commit-tree` gives the same commit, byte for byte,** as `git merge --no-ff -m <msg>`
   in a worktree (same sha with the same identity and dates).
6. **Attributes matter.** In a bare repository `merge-tree` does not read `.gitattributes` from a tree by default, so a
   `CHANGELOG.md merge=union` conflicts where today's worktree merge is clean. With `-c attr.tree=<ours commit>` the tree
   is the same as today's worktree merge. Ours is the side today's integration worktree checks out.
7. **`--signoff`** adds `\n\nSigned-off-by: <committer name> <committer email>\n`. `git var GIT_COMMITTER_IDENT` (with the
   commit env) gives that identity; drop the date part.
8. **Conflict output** of `merge-tree --write-tree --name-only -z --no-messages`: `<tree>\0<path>\0<path>\0...`, exit 1.
   Paths come once each, in index order (the same as `git diff --name-only --diff-filter=U`). Exit 0 means clean. Any
   other exit is an error: for example unrelated histories gives exit 128 and `fatal: refusing to merge unrelated
   histories`, the same text as `git merge`.

### 2.3 What closes the gap, and what does not

- Every object in the private store was written there by `index-pack`/`unpack-objects` (fetch), `merge-tree` or
  `commit-tree`. Its id is therefore the hash of its content (**invariant P**). Any sha the runner uses there (from
  `ls-remote`, from its tip records, from the release payload) means the real content.
- A re-hash check of the shared store is not enough: a writer with the same uid can swap the file between the check and
  git's read. That was found earlier, and nothing in this design depends on such a check.
- **What remains open until part 2:** completion rebases the card branch onto the base *in the card worktree*
  (`rebaseOntoBase`) before it merges. A forged base object that the rebase reads becomes card content in a new, honestly
  hashed commit. The private merge then lands it like any card change. Only the review diff can show it, and part 2
  moves the review diff and the rebases. The conflict path of `mergeMainIntoCard` (a conflict left in the worktree for the
  architect) has the same limit. Its result is the session's own commit and goes through the same review. Part 1 closes
  the merge, the push and the "main into working" path.

## 3. Options

| | A. Bare repo, `merge-tree --write-tree` + `commit-tree` (recommended) | B. Private repo with linked worktrees, `git merge` as today |
|---|---|---|
| Card fit | Exactly what the card asks for ("bare repository", merge-tree + commit-tree) | Needs a worktree per merge under the private repo |
| Speed | No checkout, no index, no files on disk | Full checkout per merge (large repos: seconds) |
| Attack surface | Reads no attributes or filters from a worktree; no smudge filters run | Checkout runs attribute-driven filters and reads worktree attributes |
| Parity work | Conflict list from merge-tree output, `attr.tree`, sign-off trailer built by hand | Closest to today's code |
| Tests | Two assertions that pin the old mechanism must be re-pinned (section 7) | The same two assertions break as well: the worktree is no longer in the shared clone |

**Recommendation: A.** Experiments 5 to 8 show byte parity is reachable. B costs a checkout per merge and still breaks the
same test assertions.

## 4. Design

### 4.1 New module `apps/runner/src/git/merge-repo.ts` (the shared helper for parts 1 to 3)

Configuration, like `setTipStore`:

```ts
export const MERGE_REPO_DIR = 'merge';
let root: string | null = null;            // <dataDir>/merge, mode 0700
export const setMergeRepoRoot = (dir: string | null): void => { root = dir; };
```

- `runner.ts` (next to `setTipStore(...)`, about line 702): `setMergeRepoRoot(join(this.paths.root, MERGE_REPO_DIR))`.
- `test/setup-git.ts`: `setMergeRepoRoot(mkdtempSync(join(fileTmp, 'merge-')))`, one per test file like the tip store.
  This is shared test setup, not a test file. Existing tests then run unchanged.
- Unset: every helper call throws `MergeRepoError('the runner merge repository is not configured')`. It fails closed,
  like an unset tip store.

Layout and key:

- `<root>/<key>.git`, where `key = sha256(realpath(git-common-dir of the clone)).hex.slice(0, 24)`. That gives one
  repository per clone (the same key as `cloneKey` in pushable-tips.ts, hashed so it is safe as a path). Two clones of one
  origin get two repositories, so the per-clone repo lock covers each one.
- Created with `git init --bare -q --object-format=<rev-parse --show-object-format of the clone>`, then
  `git remote add origin <url>` (`+refs/heads/*:refs/remotes/origin/*`). On every open, if the shared clone's
  `remote get-url origin` (that config is not writable by writers) differs, run `remote set-url origin`.
- Ref namespaces: `refs/remotes/origin/*` (origin fetches), `refs/guildwise/ingest/<sha>` (ingested tips; each open
  deletes old ones so `gc --auto` can collect them).

Every git call in the private repository goes through the existing `git()`, so `GIT_HARDEN_ARGS` and `GIT_HARDEN_ENV`
apply, with `cwd = path` and `env.GIT_DIR = path`. An explicit `GIT_DIR` keeps it working when the workstation sets
`safe.bareRepository=explicit`.

Guards on every open (`openMergeRepo`). Any hit removes the repository and creates it again (it is a cache; log a warning):

- the path or its `objects` is a symlink, or the repository is not a directory;
- `objects/info/alternates`, `objects/info/http-alternates`, `commondir` or `info/grafts` exists (the pattern of
  `scratchTampered` in scratch-clone.ts);
- `process.env` carries `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`,
  `GIT_INDEX_FILE` or `GIT_WORK_TREE`. In that case refuse with an error instead (the runner never sets them).

API (names are a suggestion; parts 2 and 3 reuse it):

```ts
export interface MergeRepo { path: string; clone: string }
/** Lock (withRepoLock(clone)) + open/verify + run. Re-entrant: callers already under the lock just run. */
export function withMergeRepo<T>(clone: string, fn: (mr: MergeRepo) => Promise<T>): Promise<T>;
/** The clone root of a worktree or clone (rev-parse --path-format=absolute --git-common-dir, strip a trailing /.git; same as worktrees.ts repoOf). */
export function cloneRootOf(dir: string): Promise<string | null>;

export function fetchOrigin(mr, branches: string[], auth?: {args; env}): Promise<GitResult>;      // fetch --no-tags -- origin <b>...
export function originTipIn(mr, branch: string, auth?): Promise<string | null>;                    // Rule B: ls-remote in mr + hasCommit(mr)
export function hasCommitIn(mr, sha: string): Promise<boolean>;
export function isAncestorIn(mr, a: string, b: string): Promise<boolean>;

/** Brings `sha` in from the shared clone through upload-pack. Refuses before fetching when `recorded` is given and differs. */
export function ingest(mr, sha: string, opts: { recorded?: string | null; what: string }):
  Promise<{ ok: true } | { ok: false; reason: string }>;

export type TreeMerge =
  | { kind: 'clean'; tree: string }
  | { kind: 'conflict'; files: string[] }
  | { kind: 'error'; message: string };   // git's own stderr, trimmed
export function mergeTrees(mr, ours: string, theirs: string): Promise<TreeMerge>;

export function commitMerge(mr, o: { tree: string; parents: [string, string]; message: string;
  signOff?: boolean; env: Record<string, string> }): Promise<string>;

export function pushFrom(mr, sha: string, dst: string /* refs/heads/x */, auth?): Promise<GitResult>;
/** Fetches `sha` from the private repo into the shared clone (objects only, no ref). */
export function bringBack(mr, sha: string): Promise<GitResult>;
/** Compare-and-swap move of a local ref of the shared clone (casUpdateRef), after bringBack. */
export function casLocalRef(mr, ref: string, next: string, expectedOld: string, why: string):
  Promise<{ ok: true } | { ok: false; reason: string }>;
```

Details that matter:

- **ingest**:
  - First `devopsWrittenFolderOf(clone)` must be clear (`git()` checks only its own cwd, and that cwd is the private
    repo). Then refuse with no fetch when `opts.recorded !== undefined && opts.recorded !== sha` (message:
    `${what} is at ${sha.slice(0,10)}, but this runner last recorded ${recorded?.slice(0,10) ?? 'nothing'}`).
  - Skip the fetch when `hasCommitIn(mr, sha)` is already true.
  - Otherwise run `git -c protocol.file.allow=always -c protocol.version=2 -c uploadpack.allowAnySHA1InWant=true fetch
    --no-tags --no-write-fetch-head <clone> +<sha>:refs/guildwise/ingest/<sha>` with `SAFE_GIT_ENV` (scratch-clone.ts).
    Fetch by sha, never by branch name, so a ref that moves after the check changes nothing. The `-c` values reach the
    child upload-pack through `GIT_CONFIG_PARAMETERS`.
  - Then check `rev-parse refs/guildwise/ingest/<sha>^{commit} === sha`.
  - Never copy object files, never set `GIT_OBJECT_DIRECTORY` or `GIT_ALTERNATE_OBJECT_DIRECTORIES`.
- **mergeTrees**: `git -c attr.tree=<ours> merge-tree --write-tree --name-only -z --no-messages <ours> <theirs>`.
  Exit 0 is clean (the first field is the tree). Exit 1 is a conflict (the fields after the tree, up to the empty field,
  are the files). Any other exit is an error. `attr.tree=<ours>` copies today's integration worktree, which checks out
  ours (experiment 6).
- **commitMerge**:
  - Run `commit-tree <tree> -p <p1> -p <p2> -m <cleaned message>`, plus `-m "Signed-off-by: <name> <email>"` when
    `signOff` is set. The identity comes from `git var GIT_COMMITTER_IDENT` with `env`, with the date dropped.
  - `cleaned` is the message after `git stripspace` whitespace cleanup, which `git merge -m` applies when it does not open
    an editor: trim each line's end, drop leading and trailing blank lines, collapse runs of blank lines. Do it in JS, or
    give `git()` an `input` option and pipe the message through `git stripspace`.
  - Add a parity unit test against `git merge --no-ff` (plain, sign-off, a title with trailing spaces).
- **Signing parity**: today the merge runs in the shared clone, so its *local* config applies. Read `commit.gpgSign`,
  `user.signingKey`, `gpg.format` and `gpg.program`/`gpg.<format>.program` from the clone
  (`git config --local --get`; that config is not writable by writers) and pass them to `commit-tree` as `-c`. Identity
  is already env (`commitEnv`).
- **pushFrom**:
  - The app tripwire in `git.ts` (`pushTripwire`) matches `cwd` against the registered repo roots. The private repo is not
    under one, so a push from there would skip the tripwire. Add a small in-memory map in git.ts
    (`setPushScope(privatePath, clonePath)`, set by `openMergeRepo`). `pushTripwire` then uses
    `scopeOf(cwd) ?? cwd` for `appRepos.watches/find`. Every push from the private repo (here and in part 3) stays under
    the fail-closed app check.
  - Auth: the same `auth(url, forge)` args/env as today (the URL is the same).
- **bringBack**:
  - Run `git -C <clone> -c protocol.file.allow=always -c protocol.version=2 -c uploadpack.allowAnySHA1InWant=true fetch
    --no-tags --no-write-fetch-head <private path> <sha>` with `SAFE_GIT_ENV`.
  - The objects land in the shared store. Local views there can still show forged content under existing ids. That is
    local only and is part 2's concern (the review diff).
- **casLocalRef**:
  - A branch not checked out in the clone's main worktree: `casUpdateRef(clone, ref, next, expectedOld, why)`.
  - A branch checked out there: require `rev-parse HEAD === expectedOld` and a clean tree, then `merge --ff-only <next>`.
    git's own ref update in a fast-forward passes the head it read as the old value, so it is a CAS too. This keeps
    today's behaviour of updating the checked-out files (completion.test.ts asserts it).
  - On failure return `{ ok: false }`. The caller never pushes again.

### 4.2 Completion (`completion.ts`)

Inside the existing locks:

1. `alreadyLanded`: wrap in `withMergeRepo(repoPath)`. Get `tip = originTipIn(mr, base, auth)` after `fetchOrigin`
   (without a remote: `ingest` of the local base sha, no record check, because nothing leaves the workstation). Run
   `ingest(head, { recorded: latestTip(...).sha, what: 'the card branch' })`. Then `isAncestorIn(mr, head, tip)`. A forged
   commit in the shared store can no longer fake "already landed".
2. `mergeLocked`: the rules check is unchanged. Then:
   - `startPoint` as in step 1 (`base branch ${base} not found` when null).
   - `ingest(sha, { recorded: (await latestTip(wt, refs/heads/<branch>))?.sha })`. A refusal returns
     `fail('merge', <reason>)`.
   - Run the already-merged check with `isAncestorIn`.
   - Get the identity (unchanged).
   - Read `expectedOld = revParse(repoPath, refs/heads/<base>)` now, before the merge.
   - `mergeTrees(mr, startPoint, sha)`:
     - `conflict`: `recordCardConflict(wt, head)`, then the same `{conflict: true, conflictedFiles, error: 'merge conflict in ...'}`.
     - `error`: ``fail('merge', `git merge ${p.branchName} failed: ${message || 'exit N'}`)``.
     - `clean`: `commitMerge(..., message: mergeMessage(p), parents: [startPoint, sha])`.
   - With a remote: `pushFrom(mr, M, refs/heads/<base>)`. Keep the protected fallback to `viaChange` and `pushFailure`
     as they are.
   - Bring back: `bringBack(mr, M)`, then advance the local base when `expectedOld` is an ancestor of M (today's
     `advanceLocalBranch` rule) through `casLocalRef(..., expectedOld)`. A refused CAS is logged, the result stays
     `{ok: true, mergeCommit: M}` (it landed on origin), and nothing is pushed again. Today a non-ff local branch is also
     skipped silently.
   - Keep the sweep of leftovers: export the cleanup of `withIntegrationWorktree` (integration.ts) as
     `sweepIntegrationLeftovers({repoPath, dir, root, tempBranch})` and call it once in `mergeLocked`. Leftover worktrees
     and the legacy `aom-integration/<ref>` branch of this card are still removed (asserted in completion.test.ts).
3. `pushBranch` (the pr path and the protected fallback): ingest the checked sha (recorded) and push it with `pushFrom`.
   With that, completion.ts never pushes from the shared clone.
4. Keep the shared-clone fetches that exist today (`fetchBase`, `localOnlyAtFinalize`, the rebase): other code reads the
   refreshed `refs/remotes`. They are refusal-only reads.
5. `integrationDir` stays in `CompletionInput`; only the sweep uses it.

### 4.3 Sync-main (`sync-main.ts`)

- `syncMainIntoWorking`: wrap the body in `withMergeRepo(repoPath)` (inside the existing lock). `attempt()`:
  - `fetchOrigin(mr, [main, working], fa)`. A failure returns `nothing`, as today.
  - `mainSha` and `workSha` via `originTipIn`. Run the up-to-date check with `isAncestorIn(mr, mainSha, workSha)`.
  - `mergeTrees(mr, workSha, mainSha)`. `conflict` or `error` gives `needs_card_merge` / `conflict` with the files, empty
    on `error` (today any failed merge reports `conflict` with the files it finds).
  - `commitMerge(message: `Merge ${main} into ${working}`)`.
  - `pushWorking` becomes `pushFrom(mr, M, refs/heads/<working>)`, with the same protected/report/retry regex handling.
  - No local ref moves today, so there is no bring-back. `ensureWorktree` fetches the new working tip right after.
  - The fallback after two retries reads `refs/remotes/origin/<main>` in the private repo.
  - A private-repo failure (`MergeRepoError`) maps to `needs_card_merge` / `push_failed`, as a failed integration
    worktree does today.
  - Call `sweepIntegrationLeftovers` for `<ref>-sync`.
  - No ingest from the shared clone is needed at all: both sides come from origin.
- `mergeMainIntoCard`:
  - The resolution, the fetch and the local-only checks stay as they are (refusals only).
  - Then `clone = cloneRootOf(worktree)`, and in `withMergeRepo(clone)`:
    - `target`: `originTipIn(mr, main)`. Without a remote, ingest the local main sha.
    - Read `head`; `trustedBefore` as today.
    - Run `ingest(head, { what: 'the card branch' })` with **no** `recorded`. Nothing is pushed here, and an architect
      may run `aom git merge-main` on unrecorded commits of its own shift. The sha is still pinned (fetch by sha). The
      record rule applies again at completion, and the result is recorded only when `trustedBefore`, as today.
    - Run the up-to-date check with `isAncestorIn(mr, target, head)`.
    - `mergeTrees(mr, head, target)`:
      - **clean**: `M = commitMerge(message: 'Merge <main> into the card branch', parents [head, target])`, then
        `bringBack(mr, M)`. Then today's `moveBranchAt(worktree, branch, head, why, op, onFail)` with
        `op = git(worktree, ['merge', '--ff-only', M])`: detached at head, fast-forward to M (updates index and files),
        CAS `update-ref <ref> M head`. `onFail`: nothing to abort.
      - **conflict**: today's last step. Run `git merge --no-ff -m ... <target>` in the worktree on its branch, so the
        conflict is left for the architect. Read the files with `diff --name-only --diff-filter=U`, and return
        `conflict_in_card`. If that merge exits 0, return `merged_into_card` as today.
      - **error**: ``{ error: `git merge ${target} failed: ${message.slice(0, 300)}` }``.
  - Return values, recording and messages are unchanged.

### 4.4 Release land (`release-publish.ts` `landByMerge` only)

- Identity is unchanged. In `withMergeRepo(repoPath)` (inside `publishRelease`'s lock):
  - `fetchOrigin(mr, [base, p.workingBranch], a)`. Check `baseRef` with `hasCommitIn` (refetch once). If it is missing:
    ``failed('land', `the main branch '${base}' does not exist on origin`)``.
  - **R**: if `hasCommitIn(mr, R)` is false after the origin fetch (ship pushed R to origin's working branch), run
    `ingest(mr, R, { what: 'the release commit' })`. The pin is the server's release record from ship. If it is still
    missing, return today's `the release commit is not in this clone ... Ship the release again.`
  - **Sign-off**: `p.land.signoff` when it is given. Otherwise detect it from the tip's tree. Refactor `dco.ts` to take a
    reader (`readFile(path)`, `listDir(path)`), with one fs reader and one git reader (`git show <tip>:<path>`,
    `git ls-tree --name-only <tip> .github/workflows/`). The detection logic stays the same.
  - `mergeTrees(mr, baseRef, R)`: a conflict or error gives the same two texts as today. Clean gives
    `commitMerge(message: Merge ${wb} into ${base} for release ${version}, signOff)`, then `pushFrom` and the same
    protected-to-PR and `withPushReport` handling.
  - Then `bringBack(mr, M)`, so the tag step (`git tag -a ... M`, `git show M:CHANGELOG.md`) and `mergeBack` in the shared
    clone find M. A bring-back failure gives
    ``failed('land', `landed ${M.slice(0,10)} on ${base}, but it could not be brought into the local clone: ...`)``.
    Retry then finds it through the "found" path.
- No local ref moves today, so there is no CAS.
- Not in this part: the "found" check and `firstParentTarget`, the tag creation and push, the notes read from
  `CHANGELOG.md`, and `mergeBack`. They still read the shared clone. Part 3 owns `mergeBack`. The tag (push and notes)
  is not named in part 3's list, so it should be added there (section 9).

### 4.5 Sandbox and private paths

- Add `'merge'` to `RUNNER_PRIVATE` (adapters/claude-policy.ts) and to the private list in `ceo/turn-files.ts`, so every
  session gets an explicit Read/Edit deny on top of the data-dir deny it already has. The directory is outside
  `worktrees/`, outside every agent dir and outside `cache/`, so no writer has it in its write allow-list.

## 5. Data model

There is no server or schema change. New on disk: `<dataDir>/merge/<key>.git` (bare, mode 0700, per clone). It is a
cache: it can be deleted at any time and is created again on the next use (a first use fetches the needed branches of
origin in full).

## 6. Risks

| Risk | Mitigation |
|---|---|
| Merge result differs from today (attributes, rename config, message cleanup, sign-off, signing) | `attr.tree=<ours>`, stripspace cleanup, built sign-off, local signing keys passed through. A parity unit test compares with `git merge --no-ff` |
| `merge.log` set in the workstation's *global* config: today `git merge -m` adds a shortlog, `commit-tree` does not | Known small difference; the reviewer accepts or rejects it. Runner merge messages are meant to be fixed text |
| Disk: the private repo duplicates the clone's objects | Accepted: alternates are what this card forbids. One repo per clone, deletable cache |
| First use is a full fetch of the needed branches | One time per clone; later fetches are incremental |
| Push from private skips the app tripwire | `setPushScope` map consulted by `pushTripwire` (4.1) |
| `safe.bareRepository=explicit` on the workstation | Explicit `GIT_DIR` on every private call |
| SHA-256 clones | `--object-format` copied from the clone |
| Rebase in the card worktree still reads the shared store | Stated limit (2.3); part 2 moves it |
| Shared clone views (card worktree checkout, tag notes) can still show forged content under existing ids | Local only; part 2 (review diff) and part 3 (tag/notes) |
| Re-entrant lock key mismatch (`cloneRootOf` path vs caller's `repoPath`) | Both are `resolve()`d clone roots. If they differ (symlinks), the result is two queues, not a deadlock. Use `realpath` in `cloneRootOf` and in callers' keys only if a test shows a mismatch |

## 7. Tests (unit only; `cd apps/runner && npx vitest run <files>`, then the full runner suite)

New file `test/merge-repo.test.ts` (plus cases in the existing suites' style, with `makeRepo`):

1. **Forged object** (AC 1). Create origin commits *from the shared clone* (loose objects there), push, then overwrite the
   loose file of origin's root tree in `repo.clone/.git/objects/xx/yyyy` (`chmod u+w`) with a zlib tree of "real entries
   plus `evil.txt`". The new tree must still differ from the real one. Then:
   - sync-main: origin main and work both moved (a real three-way merge). `syncMainIntoWorking`, and origin's `work`
     has no `evil.txt`; its tree equals a control merge made in a clean clone.
   - mergeMainIntoCard: the card branch's new commit has the control tree.
   - release land: base moved after R. The landed commit on origin has no `evil.txt`.
   - completion: the rebase is a no-op (card on the base tip). Use `setGitAfterHook` after the rebase (for example on the
     first `ls-remote` from `mergeLocked`) to push a new base commit made in the shared clone and forge its root tree, so
     the merge is a real three-way merge. Origin's `main` has no `evil.txt`.
   - Each of these fails on the old code.
2. **Alternates** (AC 2). Write `repo.clone/.git/objects/info/alternates` pointing at a directory that holds objects. Run
   the three paths. The trees and parents of the results equal a control run without it, and
   `<merge root>/<key>.git/objects/info/alternates` does not exist. Also: an alternates file planted in the *private*
   repo is removed on the next open (the repo is created again).
3. **Location** (AC 3). The repo is at `<root>/<key>.git` under the configured root, is bare, and has no alternates.
   `RUNNER_PRIVATE` contains `merge`. A builder session's sandbox settings for a worktree do not list it as writable (see
   the existing claude-policy tests).
4. **Recorded-sha mismatch** (AC 4). `ingest(mr, sha, { recorded: other })` refuses, and nothing is fetched
   (`refs/guildwise/ingest/*` empty). Through completion: a card branch moved outside a shift is refused (the existing
   Rule D test still passes) and nothing reaches origin.
5. **Lost CAS** (AC 5). In completion, use `setGitAfterHook` after the private `push` (`cwd` = the private repo) to move
   the shared clone's local `refs/heads/main` (not checked out). The result is `ok` with the merge commit, local `main`
   keeps the moved value, and exactly one `push` ran (count in the hook). mergeMainIntoCard: the existing S8 test in
   `gate-fixes-2-rework1.test.ts` covers it unchanged (it hooks the `merge` in the worktree, which is now
   `merge --ff-only`). sync-main and release land: assert that no local ref changed and one push ran.
6. **Parity**: commit-tree versus `git merge --no-ff` with the same env (plain, `--signoff`, a title with trailing
   spaces), and a `merge=union` file merged cleanly as today.

**Existing tests (AC 6).** All completion, sync-main, release and submodule-pin tests must pass. Two assertions pin the
mechanism this card removes (a merge inside a worktree of the shared clone), and no private-repo design can keep them
literally:
- `completion.test.ts` "merges through guildwise/integration/<ref> ...": `during` expects the integration worktree in
  `repo.clone`'s `git worktree list`. Change it to expect *no* integration worktree in the shared clone while auth runs.
  Keep the branch and sweep assertions.
- `completion-rule-d.test.ts` "S8 seam ...": `fired` expects `['add', 'merge']`. Hook `merge-tree` and `commit-tree` in
  the private repo instead and write the forged ref into the shared clone there. Keep every origin assertion.

Change nothing else in existing test files. Tell the reviewer about these two changes.

Not run by the builder: the real-Claude `gate.sh` run. That is for the testers.

## 8. Acceptance criteria to design

| AC | Covered by |
|---|---|
| Forged object under origin's id: refused or ignored; origin gets real content | 2.2 exp. 2, invariant P (2.3), 4.2 to 4.4; test 1 |
| `objects/info/alternates` in the shared clone has no effect | ingest by upload-pack only, guards in 4.1; test 2 |
| Repo under `<dataDir>/merge/<repoKey>.git`, no alternates, outside writable paths | 4.1 layout and guards, 4.5; test 3 |
| Ingested tip differing from the record is refused before any merge | `ingest` `recorded` check before fetching, fetch by sha; test 4 |
| Local refs move only by CAS; a moved ref refuses the update; no second push | `casLocalRef`, `moveBranchAt` CAS; test 5 |
| Existing completion, sync-main, release tests pass unchanged | Behaviour parity (4.2 to 4.4, parity test); two mechanism assertions re-pinned (section 7) |
| Reviewer's risk analysis covers completion, sync-main, release land, helper | Section 6 is the starting list |

## 9. Notes for the other cards

- Part 2 (rebases, review diff): use `withMergeRepo`, `ingest` (recorded), `fetchOrigin`/`originTipIn`. A rebase becomes
  a sequence of `merge-tree --write-tree --merge-base` plus `commit-tree` in the private repo, then `bringBack` and
  `moveBranchAt` as in 4.3. That closes the limit named in 2.3.
- Part 3 (pushes): `pushFrom` (tripwire scope already handled), `casLocalRef`. It should also take the release **tag**
  (creation, push, the notes read and the "found"/`firstParentTarget` checks in `publishLocked`). No part names the tag
  yet.
