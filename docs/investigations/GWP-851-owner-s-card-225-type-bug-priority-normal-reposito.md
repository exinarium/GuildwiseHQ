# GWP-851: no leftovers commit on a card branch that has disappeared, and sandbox placeholders put back on every exit

Card 225 (bug). Scope: `apps/runner` only. Part 2 covers backlog item abf9fb06 (the follow-ups of the GWP-848
report, section "Follow-ups").

## Question

1. When the card branch is removed from the clone while a shift runs, the worktree's `HEAD` points at a branch that no
   longer exists (an "unborn" HEAD). `commitLeftovers` treats that like a new, empty repository and commits every file.
   The result is a root commit with no history. How can the runner refuse that, and can it put the branch back safely?
2. The four GWP-848 follow-ups: put placeholders back on every exit of `mergeMainIntoCard`; make the protected-name
   stop line of `updateBranchInShift` say only what is true; resolve a committed empty placeholder against a directory
   from the working branch; and split the remaining raw-git reasons of `mergeWorkingIntoCard` into a clean reason plus
   a detail.

## Findings

### Part 1: the unborn HEAD

- `apps/runner/src/shifts/autocommit.ts:321-323`: `hasHead` is false whenever `HEAD^{commit}` does not resolve. All
  the checks (`inspectPending`, mass deletion, tree revert, install output, embedded repo, mass addition, foreign
  content) sit inside `if (hasHead)`. With an unborn HEAD the code goes straight to `git add -A` and `git commit`, and
  git makes a root commit on the missing branch name.
- What git does when the branch of a worktree is deleted (for example with `git update-ref -d refs/heads/<card>` from
  another clone user; `git branch -D` refuses for a checked-out branch):
  - The worktree's `HEAD` still contains `ref: refs/heads/<card>`, which now does not resolve.
  - The index and the working files are not touched. `git status` shows "No commits yet" and every index entry as a
    new file, so `statusLinesWithoutStubs` is never empty and the leftovers commit always runs.
  - The branch's own reflog (`logs/refs/heads/<card>`) is deleted with the ref. The worktree's HEAD reflog
    (`<common>/worktrees/<name>/logs/HEAD`) stays. That file is writable by the agent session, so it can only be
    used as a hint, never as a trusted source.
  - `git update-ref refs/heads/<card> <sha> <zero-oid>` creates the ref again only if it is still absent. It does not
    touch the index or the files.
- The trusted records of the card branch tip that the runner already keeps:
  - **TipStore** (`apps/runner/src/git/pushable-tips.ts`, `latestTip(worktree, 'refs/heads/<branch>')`). This is the
    runner's private record (mode 600, outside every sandbox). It is written at branch creation (`created`), at every
    committing shift end (`shift-end`, `supervisor.ts:4193`), and by the runner's own moves (`merged`, `rebased`). It is
    dropped only by the runner's own branch removal (S12). A branch removed by another runner process (another data
    dir) keeps its record here.
  - **`s.startSha`** (`supervisor.ts:3119`): `HEAD` at the start of this shift, read by the runner and persisted with
    the shift.
  - **Not suitable:** `recordBaseTips` (`supervisor.ts:5919`) records the base and working branch tips, not the card
    branch. The **RefJournal** (`git/ref-journal.ts`) only holds this runner's own transactions from the last 24 hours,
    and the deletion was made by another runner, so it is not in this journal. Neither is a reliable source. This
    answers the planner's open point: **TipStore, then `s.startSha`.**
- A card cannot start on an empty repository (`repo/clone.ts:297`, `toolchain/ensure.ts:610`). So in a clone that
  holds any commit at all, an unborn HEAD in a card worktree is never the first commit of an empty repository. The
  existing test `autocommit.test.ts:448` ("a repository with no HEAD commits the source only") is the R4 case: a
  `git init` with no commit anywhere.
- At shift end (`supervisor.ts:4041-4108`), `settleWorktree`, `discardOutOfScope` and `undoHistoryRewrite` run before
  `leftoversCommit`. With an unborn HEAD, `discardOutOfScope` can skip and fill `holdCommit`, so the leftovers commit
  (and its refusal note) may not be reached at all. This is why the design checks the branch first, at the top of the
  shift-end block.

### Part 2

1. **`mergeMainIntoCard`** (`git/sync-main.ts:310-327` and `345-380`). After `setPlaceholdersAside`, a throw from
   `moveBranchAt` or `git(['merge', '--no-ff', ...])` (or `undoMerge`) skips `putPlaceholdersBack`. Two exits drop
   what `putPlaceholdersBack` returns: the clean in-worktree merge at line 349, and `conflict_in_card` at line 379. A
   third gap is in `setPlaceholdersAside` itself (`adapters/sandbox-placeholders.ts:434`): it throws away the result of
   its own put-back when one name cannot be set aside.
2. **`updateBranchInShift`** (`git/update-branch.ts:454-461`). Whenever `protectedNames` is set, the line ends
   "Nothing was changed ... with the placeholder for X in place". `protectedNames` is set in three cases:
   `way.blocked` (line 274: something other than a placeholder is at the name, and no placeholder was touched),
   `set.failed` (line 283), and a failed move after the set-aside (line 301). When putting back fails, the reason
   already ends "; the placeholder for X could not be put back" (line 162), and the same line then says it is in place.
   `placeholderBlockedReason` also says "something other than the sandbox's empty placeholder", which names a
   placeholder on the path where none was involved.
3. **Committed placeholder.** `placeholdersInTheWay` skips every name that `head` already has (line 380). A committed
   empty file `.github` on the card branch, against `.github/workflows/ci.yml` on the working branch, therefore
   reaches `mergeTrees` (`update-branch.ts:237`, `sync-main.ts:292`). That gives a file/directory conflict, and the
   update stops with `result: 'conflict'`.
4. **Raw git text** in `mergeInPrivate`: the fetch failure (line 202), the `mergeTrees` error (line 243), the
   bring-back failure (line 262) and the ingest failure (line 222, which comes from `ingest`'s fetch stderr,
   `merge-repo.ts:406`) all slice git's stderr into `reason`. The `catch` at `update-branch.ts:139-143` does the same
   with any thrown message (for example `MergeRepoError: could not make the commit: <stderr>`).

## Options

### Part 1

| Option | What | Verdict |
|---|---|---|
| A. Refuse only | An unborn HEAD with any sign of earlier history → `refused: branch_gone`, nothing touched | Safe, but the card stays stuck until a person puts the branch back |
| B. Refuse, plus recovery from the trusted record (R3) | Put the branch back on the TipStore tip (or `s.startSha`) when it still exists in the clone, then the normal leftovers commit with all its checks; otherwise A | **Chosen.** Small, uses only runner-held records, creates one ref only if it is absent (CAS), touches no file |
| C. Recover from the worktree's HEAD reflog | Keeps the agent's in-shift commits as separate commits | Rejected as a source: agent-writable, and the card forbids a commit not taken from the runner's own record. Used only as a detection hint and named in the note |

With B, the agent's in-shift commits made after the trusted tip are no longer separate commits on the branch. Their
files are still in the index and the work copy, so the leftovers commit on top of the restored tip holds all of them
(squashed into one "Work in progress"). Nothing is lost. The note names the HEAD-reflog sha so a person can look at
the original commits.

### Part 2 (3): how to drop the committed placeholder

| Option | Verdict |
|---|---|
| a. Commit a "remove placeholder" commit on the card branch before merging | Rejected: it adds a commit the owner did not make |
| b. Merge trees, then edit the conflicted result (`name~HEAD` entries) | Rejected: depends on merge-ort's conflict layout |
| c. **On conflict only**, merge again from a temporary commit = head's tree without the placeholder entries (parent `head`, kept only in the private merge repository), and commit the result with the normal parents `[head, tip]` | **Chosen.** No extra commit on the branch. Clean merges are never changed. A merge base that already had the placeholder is never affected (the first, unchanged merge is clean there) |

## Recommendation and design

### 1. Part 1: `apps/runner/src/git/vanished-branch.ts` (new) and `apps/runner/src/shifts/autocommit.ts`

New module, read-only except for `restoreBranch`:

```ts
export interface VanishedBranch {
  branch: string;                 // the name HEAD points at (refs/heads/<branch>)
  restorable: string | null;      // a trusted tip that exists in the clone, or null
  hint: string | null;            // the last sha in the worktree's HEAD reflog (agent-writable: for the note only)
}

/**
 * HEAD points at a branch that does not exist, and the branch had commits before: null when HEAD resolves, or when
 * this is a truly empty repository (no trusted tip, no HEAD reflog entry, no commit anywhere in the clone).
 */
export async function vanishedBranch(worktree: string, trusted: string[]): Promise<VanishedBranch | null>;

/** Creates refs/heads/<branch> at `sha` only while it is absent (old value = zero oid). No index, no files. */
export async function restoreBranch(worktree: string, branch: string, sha: string, why: string)
  : Promise<{ ok: true } | { ok: false; reason: string }>;
```

`vanishedBranch` steps:
1. `rev-parse -q --verify HEAD^{commit}` succeeds → `null`.
2. `symbolic-ref -q HEAD` gives `refs/heads/<b>` (a detached unborn HEAD cannot happen; anything else → treat `b` as
   unknown and still refuse if 3 holds).
3. "Had commits before" when **any** of these holds: (a) `trusted` is not empty; (b) the HEAD reflog
   (`rev-parse --git-path logs/HEAD`, read as a file, last line with a non-zero new sha) has an entry; (c) the clone
   has any commit (`rev-list -n 1 --all` prints a sha). None of them → `null` (R4: the first commit is made as today).
4. `restorable`: the first sha of `trusted` with `hasCommit(worktree, sha)` (`git/git.ts:412`, unchanged).

`restoreBranch`: `git update-ref -m <why> refs/heads/<b> <sha> <'0'.repeat(sha.length)>`. If it fails because the ref
exists now (another process put it back), re-read `HEAD^{commit}`: if it resolves, report ok and go on normally.

Changes in `autocommit.ts`:
- `AutoCommitInput.cardBranch?: { trusted: string[]; restore: boolean }`. Absent: the same detection with
  `trusted = []`, and no restore. So the refusal still holds for any other caller.
- `AutoCommitRefusalReason` gets `'branch_gone'`. The `AutoCommitRefusal` fields used: `branch`, `lastKnown`
  (restorable ?? hint), all counts 0, `tree: 'branch_gone:<branch>'` (the dedupe key of `leftoversCommit`),
  `paths: []`.
- `AutoCommitResult` committed variant gets an optional `restored?: { branch: string; sha: string }`.
- `commitLeftovers`: in the `!hasHead` branch, **before** `add`:
  ```ts
  const gone = await vanishedBranch(input.worktree, input.cardBranch?.trusted ?? []);
  if (gone) {
    if (input.cardBranch?.restore && gone.restorable &&
        (await restoreBranch(input.worktree, gone.branch, gone.restorable, 'card branch put back')).ok) {
      restored = { branch: gone.branch, sha: gone.restorable };
      // fall through to the hasHead path: inspectPending and every refusal rule run as usual
    } else return { committed: false, refused: branchGoneRefusal(gone) };
  }
  ```
  Restructure so that `hasHead` is re-read after a restore (for example, compute `hasHead` after this block).
- `describeRefusal` / `refusalAdvice` / `autoCommitRefusedNote` / `refusedReport` (`supervisor.ts:9866`, default
  branch) for `branch_gone`. The texts must be true for both the agent and the owner:
  - describe: ``the card branch `<b>` is gone from the clone (another process removed it), so a commit now would start a new branch without any history``
  - advice: ``Nothing was committed and the work is still in the worktree. Put the branch back on its last commit (`git branch <b> <sha>` in the clone, which does not touch the worktree), or ask DevOps (`aom devops`) or the manager to do it, then report again.``
    When `lastKnown` is only the reflog hint, add "(check that commit first: it is the worktree's own history, not the runner's record)". When there is no sha at all, say "its last commit is not known here: ask DevOps or the manager".
  - The existing `kept` line ("Nothing was reset, restored or deleted ...") stays true, because the refusal touches
    nothing.

Changes in `supervisor.ts`:
- `leftoversCommit` (`:5639`): pass
  `cardBranch: { trusted: uniq([(await latestTip(wt.path, 'refs/heads/' + wt.branchName))?.sha, s.startSha]), restore: true }`.
  Order matters: use the TipStore record when `s.startSha` equals it or is its ancestor
  (`merge-base --is-ancestor`), else `s.startSha` first. On `r.restored`, log at warn level and post one card
  comment: ``The card branch `<b>` was gone from the clone; the runner put it back on <sha7> (its last recorded commit) and committed the work on top. Commits made in this shift after <sha7> are not separate commits any more; their files are in that commit.`` Add the reflog hint sha when there is one.
- Shift end (`:4041`): first thing inside the `mayCommit` block, call a small `cardBranchGone(s)` that runs
  `vanishedBranch` and `restoreBranch` with the same trusted list. If the branch cannot be put back, post the
  `branch_gone` refusal note once (the same `autoCommitRefusals` key) and push `'(card branch gone)'` into
  `holdCommit`, so that nothing after it commits. If it was put back, the guard and the leftovers commit run on a
  real branch. The leftovers commit itself still refuses on its own (defence in depth).
- The Rule D record (`:4191`) already skips an absent ref. Do not record anything for a refused branch.

### 2. Part 2 (1): `mergeMainIntoCard`, one put-back on every exit

In `sync-main.ts`, add and export:

```ts
/**
 * Runs `fn` while `aside` is set aside and puts the placeholders back on every exit (return or throw), once.
 * `putBack()` may be called earlier (its result is memoised). A leftover on a throw is added to the error message.
 */
export async function withPlaceholdersBack<T>(
  cwd: string, aside: PlaceholderAside[], fn: (putBack: () => string[]) => Promise<T>,
): Promise<T> {
  let notBack: string[] | null = null;
  const putBack = (): string[] => (notBack ??= putPlaceholdersBack(cwd, aside));
  try { return await fn(putBack); }
  catch (err) {
    const nb = putBack();
    if (nb.length) throw new Error(`${err instanceof Error ? err.message : String(err)}${notBackText(nb)}`, { cause: err });
    throw err;
  } finally { putBack(); }
}
```

- Both set-aside sites (the clean private merge, lines 310-328, and the in-worktree merge, lines 345-380) run their
  rest inside `withPlaceholdersBack`. Each exit calls `putBack()` where it needs the names for its text (as today).
- The exits that drop the result today now report it. `merged_into_card` and `conflict_in_card` get an optional
  `notBack?: string[]`. `resolveUpdate` appends ``; the placeholder for `X` could not be put back: if a later command fails because it is missing, ask DevOps (`aom devops`)``. `architectMergeMain` and the supervisor's `finishMainSync` call (`:6383`) log it at warn level.
- `setPlaceholdersAside` (`sandbox-placeholders.ts:417`): return `notBack` from its own roll-back
  (`{ aside: [], failed: [name], notBack }`). This adds an optional field, so callers keep working. Its callers
  append `notBackText(set.notBack ?? [])` to the "stuck" reason.
- Never put back before `moveBranchAt` finishes. The order is the same as today.

### 3. Part 2 (2): stop lines that match the path (`update-branch.ts`)

- `BranchUpdateOutcome` failed: add `placeholders?: 'blocked' | 'aside'` and `notBack?: string[]`, set by
  `mergeInPrivate` (`'blocked'` at line 274; `'aside'` at lines 283 and 301) and by `mergeWorkingIntoCardUnheld`
  (`notBack` from its `putPlaceholdersBack` call, line 152). Keep `reason` composed as today, so `branchUpdateWire`
  and the pre-shift `branchUpdateNote` text do not change.
- Move the protected-names line into an exported pure function `protectedNamesStopLine(r, workingBranch)`:
  - (a) `'blocked'`: ``The card branch was not updated with origin's <w> (<tip>): <reason>. Nothing was changed: the branch is still on <from> and the work copy is as it was.``
  - (b) `'aside'`, no `notBack`, no restore problem: today's line ("... with the placeholder for X in place.").
  - (c) `notBack` non-empty: ``The card branch was not updated with origin's <w> (<tip>): <reason>. The branch is still on <from>, but the placeholder for `X` is missing from the work copy. If a later command fails because it is missing, ask DevOps (`aom devops`) to put an empty file back at that name.`` No "Nothing was changed", no "in place".
  - When `restoreAsBefore` reported a problem (the `; <left>` part), the line also says "the work copy was not left as before: check `git status` first", and not "Nothing was changed".
- Reword `placeholderBlockedReason` (`sync-main.ts:430`) so that it names no placeholder:
  ``<what> adds files under <names>, where your work copy already has a file or folder of its own; move it away and run the command again``.
  This is a deliberate text change. The existing test at `update-branch-placeholders-supervisor.test.ts:176` checks
  only `` `scripts` `` and "was not updated", so it stays green.

### 4. Part 2 (3): the committed empty placeholder

Add a helper (in `sandbox-placeholders.ts` next to `stubEntriesAt`, or a new `git/committed-placeholders.ts`):

```ts
/** Stub names that `rev` holds as an empty regular file (EMPTY_BLOB, mode 100644 or 100755): committed placeholders. */
export async function committedPlaceholders(rev: string, run: GitRunner): Promise<string[]>;

/**
 * mergeTrees(head, incoming). On a conflict that touches a committed placeholder (a conflicted path equal to the
 * name, under `name/`, or `name~...`), merges again from a temporary commit: head's tree without those root entries
 * (ls-tree -z, filter, mktree -z; commit-tree -p head, with a fixed local identity, kept only in the merge repository).
 * Returns that tree when the second merge is clean, with `dropped` naming the placeholders; otherwise the first result.
 */
export async function mergeTreesOverPlaceholders(mr: MergeRepo, head: string, incoming: string)
  : Promise<TreeMerge & { dropped?: string[] }>;
```

- Use it in `mergeInPrivate` (`update-branch.ts:237`) and the private-merge step of `mergeMainIntoCard`
  (`sync-main.ts:292`). The merge commit keeps parents `[head, tip]`. The worktree then fast-forwards as today:
  `merge --ff-only` turns the tracked empty file into the folder.
- Only an `EMPTY_BLOB` regular-file entry at a stub name (`isSandboxStubName`) qualifies. A non-empty file, a symlink
  or a non-stub name stays a conflict (the negative test).
- The same rule covers a file-type protected name (an empty committed `bunfig.toml` against the working branch's real
  one). Cover it with one extra test if it is cheap.
- **Known limit:** when the second merge still conflicts on other files, the `--resolve` / merge-main fallback does an
  in-worktree `git merge`, which will show the file/directory conflict as well. Leave this as it is and mention it in
  the handoff. Follow-up suggestion: resolve it in the worktree after `git merge`.

### 5. Part 2 (4): clean reasons in `mergeInPrivate` and its catch

| Exit | reason | detail |
|---|---|---|
| fetch (`:199`) | ``origin's <w> could not be fetched (the details are in the runner log)`` | fetch stderr/stdout |
| ingest (`:219`) | ``the card branch could not be read (the details are in the runner log)`` | `got.reason` |
| mergeTrees error (`:240`) | GPG case: ``origin's <w> (<tip>) does not have a good signature``; otherwise ``the merge could not be made (the details are in the runner log)`` | `tm.message` |
| bringBack (`:258`) | ``the merge could not be brought back into the clone (the details are in the runner log)`` | bring-back stderr/stdout |
| catch, other than identity errors (`:139`) | ``the update stopped on an unexpected error (the details are in the runner log)`` | `err.message` |

Both consumers already log `detail` (`supervisor.ts:3023` for the update before the shift, `:7413` for the update in
the shift through `logDetail`). Identity errors keep their own plain message.

### 6. Docs

`docs/RUNNER.md`, in the paragraph on leftovers commits: one sentence on `branch_gone`. In the `aom git update-branch`
paragraph: one sentence saying that a committed empty placeholder is replaced by the working branch's folder.

## Acceptance criteria → design → tests

All tests use real temporary git repositories. Every part 2 test must fail on the base commit; check that before the fix.

| AC | Design | Test |
|---|---|---|
| 1. Branch removed during a shift, no orphan commit, nothing lost, stop line | §1 `vanishedBranch`, `branch_gone` refusal | `autocommit.test.ts`: clone with `main`, worktree on `card` with 2 commits, one tracked edit plus one untracked file. Then `update-ref -d refs/heads/card` from the main clone. Run `autoCommit({ cardBranch: { trusted: [], restore: false } })` (detection by the clone's commits and the reflog), and once with a trusted sha that does not exist. Expect `refused.reason === 'branch_gone'`, `refs/heads/card` absent, `rev-list --all` unchanged, `git status --porcelain` and file contents byte-equal before and after, and `autoCommitRefusedNote` naming `card` and "put the branch back". A supervisor harness case (the scripted adapter deletes the branch, the shift ends without a report) checks the card comment and that no root commit exists |
| 2. R3 recovery and its fall-back | §1 `restoreBranch` | Same setup with `trusted: [tipBefore], restore: true`: `committed`, `restored.sha === tipBefore`, `rev-parse HEAD^` is `tipBefore`, and the commit tree holds the edit and the untracked file. Fall-back: trusted sha `deadbeef…` that is not in the clone → `branch_gone`, nothing changed |
| 3. Empty repository still commits | §1 step 3 | Keep `autocommit.test.ts:448`, and add `cardBranch: { trusted: [], restore: true }` to one variant |
| 4. Part 2 (1) | §2 `withPlaceholdersBack` | `sync-main.test.ts` (or a new `sync-main-placeholders.test.ts`): `vi.mock('../src/git/git.ts')` with a switch so that `moveBranchAt` **throws** (clean path), and separately `git(['merge','--no-ff',…])` **throws** (conflict path: a conflicting file plus a new `scripts/x.sh` on main, and a `scripts` placeholder). Expect the rejection, then `scripts` is an empty file with its mode again. Returning a failure does not fail on the old code; only a throw does |
| 5. Part 2 (2) | §3 `protectedNamesStopLine` | Unit tests of the pure function for (a), (b) and (c), with exact sentence checks: (a) no "placeholder" and no "in place"; (b) "Nothing was changed" and "in place"; (c) no "Nothing was changed", no "in place", and names `X`. Plus updateBranchInShift-level cases: (a) the existing harness case at `:176`, with the new assertions added; (c) `vi.mock` of `putPlaceholdersBack` returning `['.github']` together with the `beforeMove` seam |
| 6. Part 2 (3) | §4 | Harness or direct `mergeWorkingIntoCard`: the card commits an empty `.github`; origin adds `.github/workflows/ci.yml`. Expect `merged`, `.github/workflows/ci.yml` present, `ls-tree HEAD .github` a tree, merge parents `[head, tip]`. Negative: card commits `.github` with content `x` → `conflict` |
| 7. Part 2 (4) | §5 | Direct `mergeWorkingIntoCard` with `vi.mock('../src/git/merge-repo.ts')` switches: `fetchOrigin` exit 128 with `fatal: …`, `mergeTrees` `{kind:'error', message:'error: …'}`, `bringBack` exit 1 with `error: …\nhint: …`. Expect the reason not to match `/fatal:|error:|hint:/`, and `detail` to contain the raw text |
| 8. Backlog item abf9fb06 linked | n/a | No `aom` command can link it from this stage (the planner had the same finding): the BA or manager links it at finalize |
| 9. Existing suites green | n/a | Per file: `autocommit`, `sign-off-paths`, `sandbox-stubs-guard`, `sandbox-placeholders*`, `update-branch*`, `aom-git-update-branch-cli`, `sync-main`, `merge-repo*`, `architect-guard`, `guard`, `half-done`, `base-merge-guard`, plus the runner typecheck |

## Risks

- **Resurrecting a branch someone meant to remove.** R3 only recreates a ref that is absent, at the runner's own
  record, and never moves another ref. If a finalize on another runner removed the branch on purpose, the restored
  branch is visible and the note says what happened. Accepted by R3.
- **Squashed in-shift commits.** After R3 the agent's commits after the trusted tip become one leftovers commit. Their
  content is kept, and the note names the HEAD-reflog sha.
- **Detection false positive** (a refusal in a clone that has commits but where an unborn HEAD was meant): only an
  agent's own `git checkout --orphan` produces that, and refusing it matches the constraint "never an orphan commit".
- **`withPlaceholdersBack` rethrow** wraps the error only when a put-back also failed, which is a double fault. The
  identity errors are thrown before the set-aside, so `instanceof` checks upstream are not affected.
- **Text changes**: `placeholderBlockedReason`, and the new `branch_gone` texts. They are listed so that the reviewer
  sees they are deliberate.
- **Size**: about 300 to 400 product lines in 6 files, plus tests. The card is already rated large.

## Follow-ups (not in this card)

- Resolve a committed placeholder against a folder in the in-worktree merge (the `--resolve` / merge-main fallback
  when other files also conflict).
- Link backlog item abf9fb06 to this card (no command for it in design or planning).
