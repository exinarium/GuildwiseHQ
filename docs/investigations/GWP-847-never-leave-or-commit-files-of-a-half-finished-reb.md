# GWP-847: never leave or commit files of a half-finished rebase or merge as Work in progress

## Question

At the end of a shift (and when a report is made) the runner commits what the agent left uncommitted as
`Work in progress` (`ShiftSupervisor.leftoversCommit` -> `autoCommit`). On GWP-836 a rebase that failed in the box left
files of `development` in the card worktree and they were committed that way, which put unrelated code on the card
branch. How should the runner make sure that no file of a half-finished rebase, merge, cherry-pick or revert is ever
committed or left behind, at the shift end, at a report, and when the next shift starts? It must keep the builder's own
work and say what it did.

## Findings

### 1. What git leaves behind: two different states

**A. An operation is still in progress.** Git stopped on a conflict (or the agent stopped half way). State files in the
worktree's own git dir (`git rev-parse --git-path <name>`, under `.git/worktrees/<card>/` for a linked worktree):
`rebase-merge/` or `rebase-apply/` (rebase, HEAD detached), `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, and
`sequencer/` for a multi-commit pick or revert. `--abort` puts things back:

| operation | abort | effect on uncommitted work |
|---|---|---|
| rebase | `git rebase --abort` | hard reset to the original head. Edits made while the rebase was stopped are lost, an autostash is applied again, untracked files stay |
| merge | `git merge --abort` (= `reset --merge`) | keeps local changes in files the merge did not touch. Git refuses to start a merge that would touch a dirty file |
| cherry-pick / revert | `git cherry-pick --abort` / `git revert --abort` | the same as a merge |

**B. The operation failed and left no state, only files (the GWP-836 case).** This is the important finding. The
ledger answer on GWP-836 says the Work in progress commit "held files left by the rebase that failed". The owner then
merged on a clean tree, so no rebase was in progress at that point. That matches git's code. `git rebase` (sequencer,
`checkout_onto`) detaches onto the new base with `reset_head`. `unpack_trees` checks the whole tree first, then writes
the files one by one. A write into a read-only folder (`scripts/` in the box) fails part way. Git then rolls back the
index lock, leaves HEAD where it was, **removes the rebase state** (`sequencer_remove_state`) and prints "could not detach
HEAD". The files it had already written stay in the working tree. The result:

- HEAD and the index are on the card branch, and no `rebase-merge/` exists;
- the working tree holds `development`'s version of every file it reached: new files of development as untracked files,
  changed files as modifications, and the card's own commits undone file by file (those paths are set back to the base
  version);
- `autoCommit` sees ordinary dirty files and commits them as `Work in progress`.

A merge or cherry-pick whose checkout fails on a read-only folder can end the same way (merge-ort's
`merge_switch_to_result` fails before `MERGE_HEAD` is written). **So a check for "operation in progress" alone would not
have prevented GWP-836.** The card's own test plan (1), "make it fail (... or a read-only folder)", tests exactly this
state. I could not run a live reproduction in this design sandbox (git outside the worktree is blocked here). The design
covers both states, and the builder's first test shows which state git 2.53 leaves.

### 2. What the runner does today

- `autoCommit` (apps/runner/src/shifts/autocommit.ts:262) skips only `MERGE_HEAD` (`merge_pending`, on purpose: the
  runner's own merge of main can wait for the architect, see `finishMainSync` supervisor.ts:6226 and `resumeMainMerge`
  :6240). A rebase, cherry-pick or revert in progress is committed: during a rebase that is a commit on a detached HEAD.
  It never notices state B. `autoCommit` is read only until it commits; autocommit.test.ts:157 checks that it never
  resets, checks out, restores, cleans, stashes or deletes anything. That must stay true.
- Shift end (supervisor.ts:3915-3978): `discardTestArtifacts`, the out-of-scope discard (skipped while `MERGE_HEAD`
  exists), then `leftoversCommit(s, 'shift_end')` and `unreportedWorkNote`.
- Reports: `leftoversCommit(s, 'report')` at :7599 (`aom handoff` checks), :9239 (tester), :9256 (investigation) and
  :9291 (build handoff). A refusal becomes `refusedReport(...)` and the agent is told why.
- Start (handleStart :2893-2934): `ensureWorktree`, then the optional pre-shift `rebaseOntoBase`, then `finishMainSync` /
  `resumeMainMerge`. Two gaps:
  - `ensureWorktreeLocked` (git/worktrees.ts:253-266) needs `currentBranch(path) === branch`. A worktree left mid-rebase
    has a detached HEAD, so **every later shift is rejected `worktree_failed`** ("exists but is on branch (detached)").
  - `resumeMainMerge` adds **any** `MERGE_HEAD` to `s.mainShas`, whatever the role and whatever was merged. The guard
    then treats what that merge brings in as main's work. A builder's own unfinished `git merge development` from an
    earlier shift would get that exemption.
- `prepareNewWorktree` (:4358) only installs dependencies for a worktree the shift just added. It is not the right hook
  for this card. The start hook belongs in `ensureWorktree` and handleStart (below).
- `restoreRepoAtEnd` (:5938) restores a read-only role's repository pointer, refs and config. It does not abort an
  operation. The rollback after it does not either.
- Helpers that exist: `rebase.ts` has private `rebaseInProgress` / `mergeInProgress` and the exported
  `abortInProgress` (rebase and merge only). `sync-main.ts` has `mergeInProgress`, `abortMerge` and `undoMerge`.
  `sign-off.ts:158` has a private `inProgress` (all five names). `devops/card-fence.ts` keeps work it takes out of a
  worktree as a commit under `refs/guildwise/refused/...` (`commit-tree` from a temporary index, the runner's own local
  identity `FENCE_IDENTITY`, `update-ref`). `refs/guildwise` is fenced from sessions (`stableRefFence`) and is never pushed.
- Notes: `this.log.warn`, `this.addProgress(s, 'status', ...)` (the shift's activity log) and
  `this.submit(s, { kind: 'comment', note })` (the card thread). These are existing message kinds, so there is no
  protocol change and an older server keeps working.

## Options

**Where the builder's work goes when it cannot be committed alone** (the open question from planning):

| | stash entry | side ref `refs/guildwise/set-aside/...` (recommended) |
|---|---|---|
| shared with | the owner's own stash, all worktrees and other sessions; `stash@{n}` numbers shift | nothing; one ref per event |
| session can delete it | yes (`git stash drop`) | no (`refs/guildwise` is fenced) |
| precedent | card-fence uses one for files after a refusal | card-fence `refs/guildwise/refused/...` |
| recovery | `git stash apply <sha>` | `git checkout <ref> -- <path>`, `git diff HEAD <ref>` |

**How to handle state B:**

1. *Check only for an operation in progress*: simple, but it misses GWP-836. Rejected.
2. *Refuse any leftovers commit after something "looks like" a failed rebase (HEAD reflog, ORIG_HEAD)*: a failed
   `checkout_onto` writes no reflog and no ORIG_HEAD, so there is nothing to look at. Rejected.
3. *Content rule (recommended)*: a pending path is foreign when its working-tree content equals another branch's
   commit `C` (base, working or main tip, or the target of the operation), differs from HEAD, **and** `C` changed that
   path since its fork from HEAD. The last condition keeps a builder's legitimate revert of their own change from
   counting. Cheap (two `diff --raw`), deterministic, and it never loses anything because everything is snapshotted first.

## Recommendation and design

Two layers. The first is a read-only **detector** inside `autoCommit`, so a half-finished operation can never be
committed, whoever calls it. The second is a **settle** step that aborts, sets aside and restores. It runs where no
session is active: at the shift end, at the start of a new shift, and on the read-only rollback.

### New module `apps/runner/src/git/half-done.ts`

```ts
export type GitOperation = 'rebase' | 'merge' | 'cherry-pick' | 'revert';

/** The operation in progress in this worktree (its own git dir via `rev-parse --git-path`, never another worktree). */
export async function operationInProgress(worktree: string): Promise<{ op: GitOperation; target?: string } | null>;
// rebase-merge/ or rebase-apply/ -> 'rebase', target = contents of rebase-merge/onto (or rebase-apply/onto)
// MERGE_HEAD -> 'merge' (target = MERGE_HEAD), CHERRY_PICK_HEAD -> 'cherry-pick', REVERT_HEAD -> 'revert',
// sequencer/ without a *_HEAD -> read sequencer/todo's first verb (pick/revert); unknown -> 'cherry-pick'

export interface ForeignSource { sha: string; /** what it brings is diff(from..sha); default merge-base(HEAD, sha) */ from?: string }
export interface ForeignPath { path: string; kind: 'added' | 'modified' | 'deleted'; source: string; strong: boolean }

/**
 * Read-only. Pending paths (temporary index, `add -A`, install-output and sandbox-stub excludes exactly as
 * autocommit's inspectPending) whose content equals a source and not HEAD.
 * Per source C (skipped when C is HEAD or an ancestor of HEAD, or when it has no merge-base with HEAD):
 *   S = diff --raw -z --no-renames <from> C (what C changed since the fork, with C's blob or a deletion)
 *   P = diff --raw -z --no-renames HEAD <pending tree>
 *   strong: path in S and P with the pending blob+mode == C's (deleted in both counts too)
 *   weak (only when C has at least one strong path): path in P whose pending blob == C's blob, C's == from's
 *        (the card's own commits undone back to the base version by the failed checkout)
 */
export async function foreignPaths(worktree: string, sources: ForeignSource[], gitPrefix: string[]): Promise<ForeignPath[]>;

export interface SettleResult {
  operation?: GitOperation;
  aborted: boolean;
  setAside: ForeignPath[];        // restored to HEAD
  keptAt?: string;                // refs/guildwise/set-aside/... (full worktree before anything was touched)
  problems: string[];             // empty = the worktree is on its branch, no operation, no foreign path
}

/**
 * Host side, no session running in the worktree. Order:
 *  1. detect the operation; read its target before aborting;
 *  2. if the tree is dirty or an operation is in progress: snapshot the whole worktree (temporary index `add -A`,
 *     install output excluded) -> `commit-tree -p HEAD` with the runner's local identity -> `update-ref
 *     refs/guildwise/set-aside/<shift8>/<branch>-<sha10>`. If the snapshot fails: STOP, touch nothing, problems=[...]
 *     (the caller then commits nothing);
 *  3. abort: `<op> --abort`; check that the operation is gone and `symbolic-ref HEAD` is refs/heads/<branch>;
 *     still in progress -> problems, stop;
 *  4. foreignPaths(sources + the operation's target); restore them: modified/deleted -> `git restore --source=HEAD
 *     --staged --worktree -- <paths>` (or checkout HEAD --); added -> `git rm --cached -q --ignore-unmatch` + unlink,
 *     confined to the worktree, never following a link (lstat), then remove folders that became empty;
 *  5. return what was done.
 * `keepMerge`: a MERGE_HEAD is left alone (the architect's main merge), steps 3-4 do not touch it.
 */
export async function settleHalfDone(worktree: string, o: {
  branch: string; sources: ForeignSource[]; keepMerge: boolean; shiftId: string; gitPrefix?: string[];
}): Promise<SettleResult>;

export function halfDoneNote(r: SettleResult, o: { branch: string; where: 'shift_end' | 'shift_start' }): string;
```

Run it under `withWorktreeHeld(worktree, 'settle', ...)` and through `withInstallOutputIgnored` for the prefix, as
`autoCommit` does. Every git call goes through `git()` from git.ts, which carries the hardened env and the runner's
hooks handling. Move `FENCE_IDENTITY` to a shared place (for example `git/identity.ts`) and export it, or copy it as
`SET_ASIDE_IDENTITY`. The commit is local evidence and is never pushed. Commit message: `set aside: worktree of <branch>
before aborting a <op>` (plain words). `sign-off.ts` `inProgress` and `rebase.ts` `rebaseInProgress` may switch to
`operationInProgress`. That is optional; do not change their behaviour.

**Why a snapshot is always taken first.** After a rebase stopped on a conflict, `rebase --abort` hard-resets: edits the
builder made while it was stopped would be lost. Restoring foreign paths also changes files. The snapshot keeps the
full state, so "never lose the builder's work silently" holds in every branch of the logic, false positives included.

### `autoCommit` (read-only detector, apps/runner/src/shifts/autocommit.ts)

- `AutoCommitInput` gets two optional fields:
  - `mergeWaits?: boolean`, default `true`, which is today's behaviour;
  - `foreignSources?: ForeignSource[]`, absent by default, so there is no check and existing callers and tests stay
    unchanged.
- New `AutoCommitRefusalReason`s:
  - `operation_in_progress` (field `operation`): a rebase, cherry-pick or revert in progress, or a merge in progress
    when `mergeWaits === false`;
  - `foreign_content` (field `paths`, at most 30): `foreignPaths(...)` is not empty.

  With `mergeWaits` true, `MERGE_HEAD` still returns `skipped: 'merge_pending'` first.
- `describeRefusal`, `refusalAdvice` and `autoCommitRefusedNote` get the two cases.
  - operation_in_progress advice: "finish it (`git rebase --continue` / `git commit`) or abort it (`git <op> --abort`),
    then report again".
  - foreign_content advice: "these files have the content of `<branch>` and are not your change: restore them (`git
    restore --source=HEAD --staged --worktree -- <paths>`, delete the new ones) and bring the branch up to date with the
    runner's command instead; if they really are your change, commit them yourself with a message that says why". When
    GWP-846 lands, name its command here.
- Nothing else changes, so the clean-tree Work in progress commit is byte-for-byte as today (AC3).

### Supervisor wiring (apps/runner/src/shifts/supervisor.ts)

Helpers:

- `keepsMainMerge(s)` = `roleKey === 'architect' && stage.startsWith('investigate')`, the same test as finishMainSync
  :6227.
- `foreignSourcesOf(s)`: `s.baseSha`, `s.baseTips`, `s.mainShas`, `await this.originTipsFor(s)`, plus the local
  `refs/heads/<base|working|main>` and `refs/remotes/origin/<base|working|main>` that resolve, without duplicates. For
  *classifying* residue the session-writable refs are acceptable: a planted ref can only make the session's own files
  be set aside (they stay recoverable), never let foreign files in. Leave out the card's own branch and anything equal
  to HEAD.

1. **`leftoversCommit(s, where)`**: pass `mergeWaits: keepsMainMerge(s)` and `foreignSources: await
   foreignSourcesOf(s)` to `autoCommit`. At a report the refusal goes back to the agent through the existing
   `refusedReport` path (:9240, :9257, :9292, :7600), which is right: the session is alive, so the runner does not abort
   under it, and the agent is told what to do. The note is deduplicated by `reason:tree` as today.
2. **Shift end**: a new `private async settleAtEnd(s)` is the first statement inside `if (msg.worktree && s.worktree &&
   msg.agent.permissions.mayCommit)` (:3915), before `discardTestArtifacts` and the out-of-scope discard. Otherwise the
   discard could throw residue away without keeping it, or skip because of `MERGE_HEAD`. It is skipped when
   `otherShiftsUse(s.worktree.path, shiftId)` (never abort under another live shift; the detector still refuses the
   commit). It calls `settleHalfDone(..., { keepMerge: keepsMainMerge(s) })`. Then:
   - something done: `this.log.warn(...)`, `this.addProgress(s, 'status', note)`, `this.submit(s, { kind: 'comment',
     note: halfDoneNote(...) })`;
   - `problems` not empty: keep `holdCommit` non-empty so there is no leftovers commit (the existing `holdCommit`
     variable), log and comment the problem.
   The existing `leftoversCommit(s, 'shift_end')` then commits only the builder's remaining work (AC1-AC3).
3. **Read-only roles at the end**: before `restoreRepoAtEnd` (:4010), call `settleHalfDone` with the same guard
   (abort only matters here; the rollback discards the rest). The snapshot ref is still taken so a reviewer's state is
   visible. This is a cheap extra; the next start also catches it.
4. **Shift start**: `EnsureWorktreeInput` gets an optional `settle?: (path: string) => Promise<void>`. In
   `ensureWorktreeLocked`, when `existsSync(path)` and `operationInProgress(path)` reports something, call it before
   `isWorktreeOn` (git/worktrees.ts:253). After `rebase --abort` HEAD is back on the branch and the normal reuse path
   runs, which fixes the `worktree_failed` loop. The supervisor passes it only when `!s.resumed` and
   `!otherShiftsUse(path, shiftId)`. A stacked card is cleaned the same way. Then, also in handleStart, before
   `finishMainSync`/`resumeMainMerge` (:2933) and only for a reused worktree (`!s.worktree.created`) that is not resumed,
   run `settleHalfDone(..., { keepMerge: keepsMainMerge(s) })` for state B residue and any merge, cherry-pick or revert
   left by a non-architect. Keep the result on `s.startSettle`:
   - log and `addProgress` it at once;
   - submit the card comment after `shift.accepted` (:3082), next to the other start notes;
   - add one line to the agent's instructions, next to `baseCommitNote` (:3180): "the runner aborted a half-finished
     <op> left in this worktree; the worktree before that is kept at `<ref>` (`git diff HEAD <ref>` shows it)".

   `resumeMainMerge` then only ever sees a merge the architect is meant to resolve. Also tighten it: push `MERGE_HEAD`
   into `s.mainShas` only when `keepsMainMerge(s)`.
5. `prepareNewWorktree` does not change. Its dependency install runs after the clean-up (:3107), so it already starts
   on a clean tree.

### Data model and protocol

There is no new server message. The notes use `kind: 'comment'` and `addProgress` status lines, which exist on every
server version, so an older or newer server is unaffected (card constraint). There is no new persisted shift field
except the optional `startSettle` in memory (not persisted; a resumed shift does not settle). The ref namespace
`refs/guildwise/set-aside/` is new and local. Follow-up, outside this card: a sweep of old set-aside refs, the same as
for `refused/`.

### Note text (example)

> At the end of shift 3f2a91c0 the worktree of guildwise/gwp-836-... had a rebase in progress (onto 96186fe). The runner
> aborted it; the branch is back on 0cde6cf. 14 files had the content of origin's development and were not your change;
> they were restored to the branch's last commit: `scripts/build.mjs`, `apps/x.ts`, ... . The worktree as it was is kept
> at `refs/guildwise/set-aside/3f2a91c0/guildwise-gwp-836-...-a1b2c3d4e5` (`git diff HEAD <ref>`). Your own uncommitted
> changes (2 files) were committed as Work in progress. To bring the branch up to date, ask the runner (do not rebase in
> the sandbox).

## Risks and traps

- **The architect's main merge must survive.** `keepMerge` applies to the architect in investigate only, as
  `finishMainSync` does. A test covers it (an architect shift end with a conflicted main merge keeps `MERGE_HEAD`,
  `merge_pending` as today).
- **Never under a live session**: the settle runs only when no other shift uses the worktree and never for a resumed
  shift. At a report, the session is alive, so it refuses instead.
- **Another worktree**: every path comes from `rev-parse --git-path` in this worktree. Do not touch the common dir's
  `MERGE_HEAD` or `rebase-merge` or another card's admin dir, and do not touch other branches.
- **False positives** of the content rule (the builder made exactly the base's change, or ran `git checkout
  origin/development -- f` on purpose): the path is set aside, not lost (snapshot ref), and the note says so. That is
  acceptable: those are the files this card must keep off the branch.
- **Snapshot first, always.** If it fails, do nothing destructive and commit nothing.
- **Untracked deletion**: unlink only paths `foreignPaths` returned as `added`, after `lstat` (no symlink follow),
  confined under the worktree, never ignored or install-output paths.
- **Autostash**: `rebase --abort` applies an autostash again. The snapshot was taken before, so it is still safe.
- **Performance**: two `diff --raw` per source (about 6 sources) per shift end. Skip the check when the pending set is
  empty.
- Read-only folders in the box do not concern this card: everything here runs on the host.

## Acceptance criteria -> design -> tests

Tests use real temporary git repositories (`makeRepo`, `sh` from test/helpers.ts; shift-level tests through
`startHarness` + `ScriptedAdapter` as in supervisor.test.ts:125-196). New file `apps/runner/test/half-done.test.ts`
covers the module; new cases go in autocommit.test.ts and supervisor.test.ts.

| AC | design | test |
|---|---|---|
| 1. Rebase in progress at the shift end: no WIP commit with the other branch's files; the rebase is aborted; the branch is on its pre-rebase commit plus only the builder's work | settleAtEnd: snapshot, `rebase --abort`, foreignPaths restore, then autoCommit | (a) conflicting rebase onto a base that adds files and ends with the rebase stopped: no rebase dir, HEAD on branch, `git log -1` WIP holds only the builder file, no base file on the branch. (b) the same base, rebase made to fail on a `chmod a-w` folder (state B): the same assertions, and the set-aside ref exists |
| 2. The same for merge, cherry-pick, revert | `operationInProgress` covers all four; `--abort` per op | one case each (conflicted merge of base, cherry-pick of a base commit, revert of an earlier commit); a merge plus a builder edit in another file: the edit is in the WIP commit alone, no merge file is committed (test plan 3) |
| 3. Clean worktree with ordinary changes: WIP commit as today | detector off when nothing is in progress or foreign; settle no-op on a clean state | the existing supervisor tests :125 and :150 unchanged, plus autocommit.test.ts: `foreignSources` given and edits unrelated to the base -> committed; a builder revert of its own committed change to the base version -> committed (no false positive, weak rule gated) |
| 4. What was found and done goes to the shift log and the card | log.warn + addProgress + `kind: 'comment'` (halfDoneNote) | shift test asserts a `shift.report` comment containing the operation, "aborted", the paths and the ref; the activity line is present |
| 5. A new shift on a worktree left mid-merge or mid-rebase starts clean | `ensureWorktree` settle hook + start settle before finishMainSync/resumeMainMerge | leave a rebase stopped in the worktree, run the next build shift: accepted (not `worktree_failed`), `startSha` is the branch tip, no operation, comment posted after accept, instruction line present; the same for a mid-merge (non-architect) |
| card constraints | keepMerge, resumed shift, other shift, report refusal | architect investigate with a main merge conflict: still `merge_pending`, `MERGE_HEAD` kept; a `handoff` report while a rebase is in progress is refused with `operation_in_progress` and nothing is aborted; a resumed shift does not settle |

Afterwards run the existing autocommit, supervisor, guard, rebase, sync-main, sign-off and worktrees tests (per file,
`timeout`). Do not touch e2e specs.

## Size

This adds one new module (about 250 lines), changes to autocommit.ts (about 60), the supervisor wiring (about 100) and
a hook in worktrees.ts, plus tests (about 400). The change is spread over several runner modules, so it is recorded as
large.
