# GWP-848: the mid-shift branch update when a new commit adds the first file under a protected name, and builder text that names only commands the shift offers

Design made before GWP-846 landed. It is based on the GWP-846 card branch
(`guildwise/gwp-846-one-aom-command-for-the-builder-that-bri`, head `599ad0218`, in Test) and on GWP-845 and GWP-847,
which have landed on `development`. See "Assumptions about unlanded dependencies".

## Question

1. **Problem A.** During a build shift the work copy holds empty placeholder files for the protected names that do not
   exist on the card branch (`.github`, `scripts`, `package.json`, ...). Claude Code's own bwrap makes them as mount
   points. When `aom git update-branch` brings in a commit that adds the first file under such a name, the update fails
   with a raw git error. How can the update succeed, or stop cleanly with the work copy unchanged, without weakening the
   sandbox?
2. **Problem B.** For an unfinished merge, the builder text names `aom git update-branch --abort` (and
   `aom git verify-merge`) even in shifts where the runner refuses those commands. How do we name only the commands that
   work in that shift?

## Findings

### Problem A

1. **Where the placeholders come from.** In a builder shift the worktree can be written, so the runner does not make
   placeholders. `createSandboxPlaceholders` runs only for a worktree the sandbox denies writes to
   (`claude-code.ts:2643`). Claude Code 2.1.296+ makes every missing protected name itself, as an empty file (the
   `/dev/null` mount point). That covers `SANDBOX_PROTECTED_FILES`, plus `.vscode` and `.idea`, which are also empty
   files. It also makes the `SCRUB_STUB_DIRS` as empty folders. They stay on disk for the whole shift. The supervisor
   removes them at shift end (`removeSandboxStubs`, `supervisor.ts:4015`). Outside the box, where the runner works, they
   are plain empty untracked files.
2. **The failure, reproduced** in a temporary repository with git 2.x. The card branch has no `scripts`, `.github` or
   `package.json`, and the worktree holds empty untracked files with those names. A `git merge --ff-only <commit adding
   scripts/x.sh, .github/workflows/ci.yml, package.json>` prints:
   ```
   error: The following untracked working tree files would be overwritten by merge:
   	.github
   	package.json
   	scripts
   Please move or remove them before you merge.
   Aborting
   ```
   git checks this before it writes anything, so nothing is half done. After the three placeholders are removed, the
   same ff-only succeeds and `scripts/x.sh` is present. If an untracked file of the builder (`dep.txt`) is also in the
   way, git fails the same way, again before writing anything.
3. **Where the raw text reaches the builder.**
   - `mergeInPrivate` → `moveBranchAt(..., git merge --ff-only)` returns `reason` as the first line of git's stderr
     (`git.ts:453`).
   - `mergeWorkingIntoCardUnheld` turns it into `failed: "the card branch was not moved: error: The following untracked
     working tree files would be overwritten by merge:"`.
   - GWP-846's `updateBranchInShift` prints `The card branch was not brought up to date with origin's <w>: <reason>.`
   - The same raw reason reaches the GWP-845 build-start note through `branchUpdateNote` `failed`. That path is rare,
     because the stubs are removed at the previous shift's end.
4. **`--resolve` has the same defect.** `mergeMainIntoCard` (`sync-main.ts:203`) brings the merge into the worktree in
   two ways: the clean path uses `moveBranchAt` + `merge --ff-only`, and the conflict path runs `git merge --no-ff
   <tip>`. The no-ff merge fails on the placeholder without unmerged files. That leads to `merge --abort` and
   `{ error: "git merge <sha> failed: error: The following untracked …" }` (line 337), which is raw too.
5. **Restore is incomplete today.** `restoreAsBefore` (`update-branch.ts:225`) removes untracked files that were not
   there before. It does not bring back an untracked file that was there before and is now gone. A placeholder the
   update took aside would therefore stay missing.
6. **Sandbox effect of taking a placeholder aside.** The runner unlinks the placeholder on the host, and only for a name
   the incoming commits create.
   - In the bwrap that is running at that moment (the Bash command that runs `aom git update-branch`), Linux ≥ 3.18
     detaches a mount whose mount point is unlinked in another namespace. Until that one Bash command ends, the new
     `scripts/` is not covered.
   - From the next Bash command on, Claude Code binds over the now-existing name as it does for any existing protected
     name.
   - The card's constraint accepts that a name the incoming commits create loses its placeholder. The window is limited
     to the remainder of the current command. Risks below.
7. **A committed empty placeholder** (an empty blob named `scripts` tracked on the card branch, as the old WIP commits
   made) against a working branch that adds `scripts/x.sh` is a file/directory conflict in `mergeTrees`. It is reported
   as `conflict` with files and is not a placeholder collision in the work copy. It is out of scope here; see
   Follow-ups.

### Problem B

GWP-846 names the abort and verify commands in these builder texts:

| Text | Where (GWP-846 branch) | Names | Correct today? |
|---|---|---|---|
| Guard `merge_unresolved`, builder variant | `guard.ts:997` | `aom git verify-merge` and `aom git update-branch --abort` | **No.** It is always shown. A builder can have `MERGE_HEAD` without the command being offered: its own in-box `git merge`, an older server, or `refused`. `--abort` is then refused by `updateBranchRefusal`. `verify-merge` reaches `updateBranchGit` only while `s.inShiftUpdate.state === 'merging'`; otherwise it falls to `architectGit`, which refuses non-investigate stages. |
| `IN_PROGRESS_HINT` in `updateBranchInShift` / `resolveUpdate` | `update-branch.ts:310` | `--abort` | Yes, because the refusal check runs first. It should still use the same helper so the texts cannot drift apart. |
| `--resolve` `conflict_in_card` reply | `update-branch.ts` `resolveUpdate` | `verify-merge`, `--abort` | Yes, because the merge is the runner's and the command is offered. |
| `updateBranchCommandNote` | `shift-prompt.ts` | `--resolve`, `--abort`, `verify-merge` | Yes, because it is only added when offered. |
| `branchUpdateNote` `failed` (build start) | `shift-prompt.ts:756` | none | The reason may be "a merge is in progress in the card worktree", which gives no way out. Add the steps. |

The offered set is already computed per shift:
- **abort:** `updateBranchOffered(msg)` (`supervisor.ts`, GWP-846). The server offer `prepare.updateBranchCommand` is
  present, has no `refused`, and the role may commit and edit; also not stacked.
- **verify:** `s.inShiftUpdate?.state === 'merging'`, meaning the merge in progress is the runner's `--resolve` merge.
- **question:** `aom question` is a report of kind `question`. The guard runs only for `outcome` reports
  (`supervisor.ts:9190`), so a question is never held by `merge_unresolved`. It is always available to a card shift,
  so it is the safe way out when nothing else is offered.

## Options

### A. Problem A

| Option | Pros | Cons |
|---|---|---|
| A1. Delete every untracked stub before any update | Simple | It strips protection from names that still do not exist, which the card's constraint forbids |
| **A2. Take aside only the placeholders the merge result creates; put back every one whose name is absent afterwards (chosen)** | Minimal: only colliding names lose a placeholder. One rule covers success (the name now exists, so nothing is put back) and stop (the name is absent, so it is put back). | A small helper with lstat bookkeeping |
| A3. Add the stub names to `info/exclude` so git treats them as ignored and overwrites them | No unlink code | Changes a file in the shared clone, affects every worktree and `git status` for agents, and the restore on stop is still needed |
| A4. Stop with a clear line, never take placeholders aside | Safe | Problem A stays: the update never works in this case |

### B. Problem B

| Option | Pros | Cons |
|---|---|---|
| **B1. One shared helper `unfinishedMergeSteps({ abort, verify })`; every builder text for an unfinished merge uses it with the flags the supervisor computes for the shift (chosen)** | One sentence, no drift, the offered set comes from the shift | A new `GuardInput` field |
| B2. Guard reads `msg` itself | No new field | The guard is a pure function of `GuardInput` today; keep it so |
| B3. Name `git merge --abort` when the command is not offered | Gives a way out | It is the GWP-836 trap: an in-box merge abort or reset fails on read-only folders and leaves files behind |

## Recommendation and design

### 1. `apps/runner/src/adapters/sandbox-placeholders.ts`: three new exports

```ts
/** A sandbox placeholder taken out of the way of a merge: its name, kind and mode, to put back the same. */
export interface PlaceholderAside { name: string; kind: 'file' | 'dir'; mode: number }

/**
 * Of the protected names (SANDBOX_STUB_NAMES) that `head` does not have and `incoming` (the merge result, or the tip
 * merged) does, what stands at that name in `cwd`:
 * - `aside`: a placeholder in git's way. That is an empty untracked regular file (any incoming entry), or an empty
 *   folder where `incoming` has a file.
 * - `blocked`: anything else in git's way. That is a non-empty or tracked file, a symbolic link, or a non-empty folder
 *   where `incoming` has a file. It is never touched.
 * A folder where `incoming` has a folder is not in the way (git merges into it).
 * `run` reads the trees: the private merge repository (`gitIn(mr, …)`) in update-branch, the worktree in sync-main.
 */
export async function placeholdersInTheWay(
  cwd: string, head: string, incoming: string,
  run: (args: string[]) => Promise<{ stdout: string; exitCode?: number }>,
): Promise<{ aside: string[]; blocked: string[] }>;

/**
 * Removes the given placeholders (only while each is still an empty file or empty folder, never through a symbolic
 * link) and records each one. Throws nothing. A name that cannot be removed is returned in `failed`, and those already
 * removed are put back before returning.
 */
export function setPlaceholdersAside(cwd: string, names: string[]): { aside: PlaceholderAside[]; failed: string[] };

/**
 * Puts back each placeholder whose name is absent now. An empty folder left at the name (git clean removed the files
 * under it) counts as absent and is removed first, deepest first, only while empty. A name that exists with content
 * now (the merge brought it in) is left alone: no placeholder is needed. Returns the names that could not be put back.
 */
export function putPlaceholdersBack(cwd: string, aside: PlaceholderAside[]): string[];
```

Notes for the builder:
- **Reading the trees.** `ls-tree -z <rev> -- <SANDBOX_STUB_NAMES…>` at both revs gives the mode and type of each root
  name, as `placeholderPathsBetween` does.
- **Untracked check.** Use `git ls-files --error-unmatch -- <name>` in `cwd`, as `untrackedSandboxStubs` does.
- **Kinds and modes.** Keep the kind and the `lstat` mode. Put a file back with `openSync(p, 'wx', mode & 0o777)` and a
  folder back with `mkdirSync(p, mode & 0o777)`. Never use a recursive mkdir.
- Do not change `createSandboxPlaceholders` or `removeSandboxStubs`.

### 2. `apps/runner/src/git/update-branch.ts`: `mergeWorkingIntoCardUnheld` / `mergeInPrivate`

**In `mergeInPrivate`**, after `bringBack` and **before** the `updateBranchSeams.beforeMove` seam, so a test can fail
the move after the set-aside:

```ts
const way = await placeholdersInTheWay(worktree, head, result, (args) => gitIn(mr, args));
if (way.blocked.length)
  return { result: 'failed', from: head, tip, protectedNames: way.blocked,
    reason: `origin's ${working} adds files under the protected name${way.blocked.length > 1 ? 's' : ''} ${quoted(way.blocked)}, where your work copy has something other than the sandbox's empty placeholder; move it away and run the command again` };
const set = setPlaceholdersAside(worktree, way.aside);
if (set.failed.length)
  return { result: 'failed', from: head, tip, protectedNames: set.failed,
    reason: `origin's ${working} adds files under the protected name ${quoted(set.failed)}, and the sandbox's empty placeholder there could not be moved out of the way` };
holder.aside = set.aside; // a mutable holder passed in by mergeWorkingIntoCardUnheld
```

**Then the move.** When `moveBranchAt` fails, replace the raw first line with `moveFailureReason(moved)`:
- `opFailed` stderr has "untracked working tree files would be overwritten": parse the tab-indented paths and return
  "it adds <paths>, which are untracked files in your work copy: move or commit them, then run the command again".
- The reasons `moved since it was checked` and `moved while the runner worked on it` are already the runner's own text:
  keep them.
- Anything else: "git could not move the branch (the details are in the runner log)".

Put the raw git text in a new `detail` field.

**In `mergeWorkingIntoCardUnheld`**, on every exit, including `merged` (a no-op there because the names exist):
`putPlaceholdersBack(worktree, holder.aside)` runs **after** `restoreAsBefore`, because `git clean` may leave an empty
`scripts/` folder. If any name cannot be put back on a non-merged exit, append "; the placeholder for X could not be put
back" to the reason. This is the same pattern as the existing `left` handling.

**The outcome type** gets new optional fields:

```ts
| { result: 'failed'; reason: string; from?: string; tip?: string;
    /** Protected names that collided (taken aside and put back, or in the way). */
    protectedNames?: string[];
    /** Raw git text for the runner log only; never shown to an agent. */
    detail?: string }
```

`branchUpdateWire` (`supervisor.ts:9705`) maps fields one by one, so neither `detail` nor `protectedNames` leaks onto
the wire.

**Reasons stay one line.** Normalise `reason` with `.replace(/\s*\n\s*/g, ' ')` before returning.

**The builder's line** (`updateBranchInShift`, failed branch). When `r.protectedNames?.length` is set, the message is:

> The card branch was not updated with origin's `<w>` (`<tip7>`): <reason>. Nothing was changed: the branch is still on
> `<from7>` and the work copy is as it was, with the placeholder for `<names>` in place.

Otherwise keep GWP-846's text, which now carries the clean reason. Return `detail` in `UpdateBranchCommandResult` as
`logDetail?: string`. `updateBranchGit` in the supervisor logs it with `this.log.warn` (the runner log redacts). The
build-start caller (`supervisor.ts:3016`) also logs `r.detail` when present.

### 3. `apps/runner/src/git/sync-main.ts`: `mergeMainIntoCard` (the `--resolve` path, also `aom git merge-main`)

Use the same helper, in two places:
- **Clean path.** Before `moveBranchAt`, set aside `placeholdersInTheWay(worktree, head, result, gitIn(mr))`. On a
  failed move, put them back and return a clean error, built the same way as in §2.
- **Conflict path.** Before `git merge --no-ff <mainSha>` in the worktree, set aside the placeholders for
  `placeholdersInTheWay(worktree, head, mainSha, gitIn(mr))`: names absent at head and present at the tip.
- **After the no-ff merge:**
  - success or `conflict_in_card`: call `putPlaceholdersBack`. It puts back only names that are still absent, for
    example a name the tip has but the merge did not bring.
  - `files.length === 0` (merge aborted), and `aborted_out_of_scope` after `undoMerge`: call `putPlaceholdersBack`, then
    return the clean error.
  - A remaining untracked-overwrite error maps to the same clean text as §2, with no raw stderr.
- Leave a `blocked` result as an error with the clean line; nothing is touched.

This is unconditional. When the worktree has no placeholder, `aside` is empty and nothing changes, which covers the
architect's `merge-main` and step 5 of the build-start sync.

`--abort` after `--resolve` does not put placeholders back. The name goes away with the aborted merge, and Claude Code
makes the mount point again on its next Bash command, as it did at shift start.

### 4. Problem B: `packages/shared/src/prompt/shift-prompt.ts`

```ts
/** The commands this shift offers for a merge in progress (the runner computes them per shift). */
export interface UnfinishedMergeCommands {
  /** `aom git update-branch --abort` works (the server offered the command, not refused). */
  abort: boolean;
  /** `aom git verify-merge` finishes it (the merge is the runner's `aom git update-branch --resolve` merge). */
  verify: boolean;
}

/** What the builder can do about a merge in progress, naming only commands that work in this shift. */
export function unfinishedMergeSteps(o: UnfinishedMergeCommands): string {
  const finish = `fix the conflicted files so both sides keep their intent, \`git add\` them, \`git commit --no-edit\`${o.verify ? ', then `aom git verify-merge`' : ''}`;
  return o.abort
    ? `finish it (${finish}) or undo it with \`aom git update-branch --abort\``
    : `finish it: ${finish}. If you cannot finish it in this shift, say what blocks you with \`aom question\``;
}
```

Use it in every builder text for an unfinished merge:

- **`guard.ts`, builder variant of `merge_unresolved`.**
  - New text: `A merge is still in progress in the worktree: ${unfinishedMergeSteps(input.unfinishedMergeCommands ?? { abort: false, verify: false })}`.
  - New `GuardInput` field `unfinishedMergeCommands?: UnfinishedMergeCommands`. When it is absent, no optional command
    is named (the safe default).
  - The architect text stays as it is.
- **`supervisor.ts` `guardInput`.** Add
  `unfinishedMergeCommands: { abort: updateBranchOffered(msg) && !!s.worktree, verify: s.inShiftUpdate?.state === 'merging' }`
  for card shifts. Both flags come from the shift; nothing is hard-coded.
- **`update-branch.ts`.** Replace `IN_PROGRESS_HINT` with
  `' ' + capitalised(unfinishedMergeSteps({ abort: true, verify: <merging> }))`. The command was offered, otherwise it
  would have been refused first. Pass `verify` from the context: add `merging?: boolean` to
  `UpdateBranchCommandContext`, set from `s.inShiftUpdate?.state === 'merging'`. The `conflict_in_card` reply keeps its
  text: it names `verify-merge` and `--abort`, and both work.
- **`branchUpdateNote`, `failed` branch.** When `u.reason` matches `/merge is in progress/`, append
  ` A merge is in progress in your work copy: ${unfinishedMergeSteps(o.merge ?? { abort: false, verify: false })}.`
  Extend GWP-846's third parameter to `o: { command?: boolean; merge?: UnfinishedMergeCommands }`. The supervisor
  passes `{ command: offered, merge: { abort: offered, verify: false } }`. At build start nothing is the runner's
  `--resolve` merge yet.
- Export `unfinishedMergeSteps` and `UnfinishedMergeCommands` from the shared index, as `updateBranchCommandNote` is.

### 5. Docs

- `docs/RUNNER.md`, the `aom git update-branch` paragraph (GWP-846): add two sentences.
  - "When the working branch adds the first file under a protected name (such as `scripts/` or `.github/`), the runner
    takes the sandbox's empty placeholder for that name out of the way. Placeholders for names that still do not exist
    stay. If the update cannot be done, it stops with one line, and the work copy, placeholders included, is as before."
  - "Texts about a merge in progress name `--abort` and `verify-merge` only when they work in the shift."
- The header comment of `sandbox-placeholders.ts`: one line on the three new helpers.

## Acceptance criteria → design → tests

All tests use real temporary git repositories.

| AC | Design | Test |
|---|---|---|
| 1. The update succeeds when a commit adds the first file under a protected name | §1 `placeholdersInTheWay`/`setPlaceholdersAside`, §2 | `apps/runner/test/update-branch-command-supervisor.test.ts` (GWP-846's file), new case. The card branch has no `.github` and no `scripts` (assert). In the shift script, write empty 0444 files `.github` and `scripts`, simulating bwrap. Land `.github/workflows/ci.yml` on origin. `update` gives ok. `.github/workflows/ci.yml` exists, the tip is an ancestor of HEAD, and `.github` is a folder, not an empty file. |
| 2. Other placeholders stay | Only `aside` names are touched | Same case: `scripts` is still an empty untracked file with the same mode, and `git ls-files --others` still lists it. |
| 3. One clear line on stop, no raw git | §2 `moveFailureReason`, `protectedNames`, normalised reason | Stop case. Same setup, plus the builder's untracked `dep.txt`, which the landed commit also adds. `update` gives `ok: false`. The error has no `\n`, contains `.github` and "was not updated", and does not match `/error:|would be overwritten|Aborting|Please move/`. A second case: `scripts` is a non-empty untracked file (blocked): the line names `scripts` and nothing is touched. |
| 4. Work copy exactly as before | `restoreAsBefore` then `putPlaceholdersBack` | Stop case: HEAD and branch are unchanged, `git status --porcelain --untracked-files=all` is identical before and after, `.github` and `scripts` are empty files with their old mode, `dep.txt` is kept, and there is no `MERGE_HEAD` and no `rebase-merge`/`rebase-apply` dir. Unit level in `apps/runner/test/sandbox-placeholders.test.ts`: aside → `git clean` leaves an empty `scripts/` → put back gives an empty file; a name that now exists with content is not put back. A direct `mergeWorkingIntoCard` case with `updateBranchSeams.beforeMove` writing a colliding untracked file covers the failure **after** the set-aside. |
| 1 to 4 for `--resolve` | §3 | One supervisor case: a conflicting `clash.txt` plus a new `scripts/x.sh` on origin, and a `scripts` placeholder. `--resolve` leaves the conflict and `scripts/x.sh` is present. Then `--abort` gives a clean branch. One case where the no-ff merge fails on an untracked collision: a clean error, and the placeholder is back. |
| Test plan 3: a file-type protected name | §1 (an incoming blob against an empty file) | Same as AC1 with `package.json`: the card branch has none, an empty placeholder exists, and origin adds `package.json` with content. The update succeeds and the content is present. |
| 5. Abort named when offered | §4, `abort: true` | `packages/shared/test/update-branch-command.test.ts`: `unfinishedMergeSteps({abort:true,verify:true})` names both. In the supervisor test (GWP-846's existing conflict case), the guard detail after `--resolve` contains `aom git update-branch --abort` and `aom git verify-merge`. |
| 6. Not named when not offered | §4, `abort: false` | Shared: `{abort:false,verify:false}` has no `update-branch` and no `verify-merge`, and names `git commit --no-edit` and `aom question`. Supervisor: a build shift **without** `prepare.updateBranchCommand` (and one with `refused: 'reviewed'`), where the builder makes a conflicting `git merge` itself (in the harness, from the script) and then hands off. The handoff gets 422 `merge_unresolved`, and the detail has no `update-branch` and no `verify-merge`. `branchUpdateNote({result:'failed', reason:'a merge is in progress in the card worktree'}, 'main', {merge:{abort:false,verify:false}})` names no `aom git update-branch`. |
| 7. Existing suites stay green | — | Run per file: `update-branch-supervisor.test.ts`, `update-branch-command-supervisor.test.ts`, `aom-git-update-branch-cli.test.ts`, `sync-main.test.ts`, `sandbox-placeholders.test.ts`, `sandbox-placeholders-leak.test.ts`, `sandbox-stubs-guard.test.ts`, `architect-guard.test.ts`, `guard.test.ts`, `handoff-guards.test.ts`, plus shared `branch-update.test.ts`, `update-branch-command.test.ts` and `prompt.test.ts`. GWP-846's conflict test checks `toContain('aom git update-branch --abort')` in the guard detail. It stays true because that shift offers the command. |

## Assumptions about unlanded dependencies (GWP-846)

1. `updateBranchInShift(ctx, mode)`, `resolveUpdate`, `UpdateBranchCommandContext`, `UpdateBranchCommandResult`,
   `IN_PROGRESS_HINT` and `boxCannotWrite` land in `apps/runner/src/git/update-branch.ts` as on the GWP-846 branch. If
   they move or are renamed, apply §2 and §4 to the new names. The behaviour is unchanged.
2. `updateBranchOffered(msg)` / `updateBranchRefusal(msg)` and `ActiveShift.inShiftUpdate` (`state: 'merging' | 'done'`)
   land in `supervisor.ts`. The `abort` and `verify` flags are computed from them. If the offer test changes, compute
   `abort` from whatever decides that `git.update_branch` is allowed.
3. The builder variant of `merge_unresolved` in `guard.ts` lands as on the branch (unconditional `--abort` and
   `verify-merge`). If GWP-846 reworks it, §4 replaces whatever builder text it lands with.
4. `branchUpdateNote(u, base, o: { command?: boolean })` lands with the third parameter. §4 extends that object. If it
   lands with another shape, add `merge` to it.
5. GWP-846's `--resolve` uses `mergeMainIntoCard` with `mainBranch = baseBranch = working`. §3 changes
   `mergeMainIntoCard`, so the architect's `merge-main` gets the same handling, which is harmless when there are no
   placeholders. If `--resolve` gets its own function, put §3 there instead.
6. `mergeWorkingIntoCard` stays the default update path, with `restoreAsBefore` on non-merged exits and
   `updateBranchSeams.beforeMove`.

## Risks

- **Sandbox window (finding 6).** After a name is taken aside, the bwrap that is still running (the Bash command that
  ran `aom git update-branch`) no longer has its mount at that name until the command ends. The name now exists on the
  card branch, and the next command binds over it. The card accepts that this name loses its placeholder, and no
  other name is touched.
- **Removing a file that is not a placeholder.** Guarded in three ways: only empty untracked regular files or empty
  folders, only for names absent at HEAD and present in the result, never through a symbolic link. Anything else is
  `blocked` and stops the update.
- **Changing `mergeMainIntoCard`** affects the architect's `merge-main` and the build-start step 5. Both see
  `aside = []` in a worktree with no placeholder. `sync-main.test.ts` and `architect-guard.test.ts` must stay green.
- **A race with the box.** Between the set-aside and the move, Claude Code could make the mount point again if another
  Bash command starts. In the in-shift case that cannot happen, because the builder's command blocks on the RPC.
  Subagents could in theory. The ff then fails, and the stop path puts back what it removed (`'wx'` never overwrites).
- **Size.** About 200 product lines across shared, the runner git code, the guard and the supervisor, plus tests.
  Recorded as large.

## Follow-ups (not in this card)

- A **committed** empty placeholder on the card branch (finding 7) gives a file/directory conflict against a working
  branch that adds files under that name. It could be resolved by the runner, because a committed placeholder is never
  work. Suggested for the backlog.
- Other `failed` reasons in `mergeWorkingIntoCard` still carry a slice of git's text: "could not be fetched", "the
  merge could not be made", "could not be brought back". They are not in this card's case, and the same
  `detail`/clean-reason split could be applied later.
- Backlog item c67f627e is closed into this card at finalize.
