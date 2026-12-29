# GWP-846: `aom git update-branch`, one in-shift command that brings the card branch up to date

Revised after GWP-845 landed (`c84198102`, `3b224b0af`). The section "Review of the assumptions" says what changed. The
rest of the report is the design as it now stands.

## Question

During a build shift the builder cannot bring the card branch up to date with the working branch (`development` for
GWP). `git rebase` and `git merge` run inside the agent's box. There `scripts/`, `package.json`, `.github/`, the lock
files and the other names in `SANDBOX_STUB_NAMES` (`apps/runner/src/adapters/sandbox-placeholders.ts:119`) are
read-only, so any incoming commit that touches them makes the operation fail halfway. On GWP-836 this left `development`
files in the work copy, and they were committed as Work in progress.

The card asks for one `aom` command that does the update outside the box, with the same skip rules as the build-start
update of GWP-845. It must never leave a merge or rebase half done, it must refuse for stacked cards and after a classic
review verdict, and it must stay invisible to older runners.

## Review of the assumptions (against the landed GWP-845)

| # | Assumption | Landed code | Verdict |
|---|---|---|---|
| 1 | GWP-845 merges, through `mergeMainIntoCard` with the working branch as `mainBranch` | It merges, but through a new function `mergeWorkingIntoCard` in a new file `apps/runner/src/git/update-branch.ts`. The function merges origin's tip (ls-remote) in the private merge repository and moves the branch by compare-and-swap. It does not call `mergeMainIntoCard`. | **Revised.** The default mode of the command calls `mergeWorkingIntoCard`, the build-start function, so there is still one sync path. `--resolve` uses the existing "leave the conflict" path of `mergeMainIntoCard`. |
| 2 | GWP-845 has a report-only conflict mode that leaves the worktree untouched | `mergeWorkingIntoCard` returns `{ result: 'conflict', from, tip, files }` from `mergeTrees` before anything is brought back. Its `restoreAsBefore` then checks HEAD, the branch, no merge or rebase in progress, a clean tracked tree and no new untracked files. | Holds. `onConflict: 'report'` is **not** added to `mergeMainIntoCard`, because the report-only mode is `mergeWorkingIntoCard` itself. |
| 3 | The static skip rules are in `claim.ts` | They are in `claim.ts`, inline: the local `keepsReviewed` (classic, `reviewed_sha`, `POST_REVIEW_STAGES`), `worktree.stack`, `card.worktree_card_id`, a read-only worktree, plus `!rebase` and `stage === 'build'`. | Holds. Use the `keepsReviewed` local. Do not copy `!rebase`: the in-shift command is allowed in a build whose pre-shift rebase ran. |
| 4 | The build-start update has its own field or capability, separate from `prepare.updateBranch` | GWP-845 **took** the names `ClaimResult.updateBranch` and `prepare.updateBranch` (`{ workingBranch }`, the before-shift merge). It sends the field with no capability; an older runner drops the key. It also took `ActiveShift.branchUpdate` (the `BranchUpdateWire` sent in `shift.started`) and `branchUpdateNote(u, base)` in `shift-prompt.ts`. | **Revised.** New names: `prepare.updateBranchCommand`, `ClaimResult.updateBranchCommand`, `ActiveShift.inShiftUpdate` and `updateBranchCommandNote(base)`. There is no capability string: the note is added by the runner, and an older runner strips the unknown key, as GWP-845 does. |
| 5 | A start-of-shift conflict note tells the builder to resolve the conflict | It exists: `branchUpdateNote` with `result: 'conflict'` lists the files and says "Resolve the conflict first: " + `branchUpdateResolveText(tip)`. That text tells the builder to "merge `<tip>` into the branch", which is a `git merge` in the box, the very thing that fails on read-only folders. | Holds. As designed, when the command is offered the conflict note says `aom git update-branch --resolve` instead (details below). |

## Findings

1. **Two existing mechanisms, both outside the box.**
   - `mergeWorkingIntoCard` (`apps/runner/src/git/update-branch.ts:58`, GWP-845):
     - The merge is made in the private merge repository from origin's tip (Rule B), with the S4 local-only check and
       the commit-as identity and sign-off.
     - The branch moves by `moveBranchAt` + `git merge --ff-only`, run by the runner process.
     - It refuses (`failed`, with a reason) when a merge or rebase is in progress or tracked files are dirty.
     - On a conflict it touches nothing.
     - It holds the worktree itself (`withWorktreeHeld(..., 'update')`).
   - `mergeMainIntoCard` (`apps/runner/src/git/sync-main.ts:203`): on a conflict the runner process brings `main` in and
     runs `git merge --no-ff` **in the worktree** (lines 312-347). The non-conflicting files, including those in folders
     that are read-only in the box, are written by the runner, and only the conflicted files are left for the agent. With
     `scopeCheck`, a conflict in a file the agent cannot write is undone and verified (`undoMerge`,
     `aborted_out_of_scope`). The architect's `aom git merge-main` uses it through `architectMergeMain`
     (`architect-git.ts`).
2. **`mergeMainIntoCard` accepts the working branch as `mainBranch`.** With `baseBranch` equal to `mainBranch` the extra
   base check is skipped (`base !== main`). The commit message is `Merge <working> into the card branch`, the same as
   `mergeWorkingIntoCard`'s.
3. **The guard has to learn about a mid-shift move.** `builder_edited_e2e` judges E2E paths against `input.baseSha`
   (`guard.ts`). Without advancing `s.baseSha`, every E2E spec that `development` changed would count as edited by the
   builder. The build-start path already moves the base through `preShift.base = r.tip` (`supervisor.ts:2961`, then
   `:3066`). The in-shift path must do the same by hand: `s.baseSha`, `s.mainShas` (the guard's merge exemption) and
   `recordBaseTips(s, true)`.
4. **The runner cannot decide the classic post-verdict rule alone.** `shift.start` has `worktree.stack` but nothing about
   the verdict. The server has to say whether the command is allowed.
5. **Older runners.** `ShiftStart.prepare` is a plain `z.object`, so unknown keys are stripped
   (`packages/shared/test/branch-update.test.ts`, "an unknown prepare key ... is dropped"). A runner-added note (like
   `baseCommitNote`, or GWP-845's `branchUpdateNote`) appears only on a runner that has the code. So AC7 needs no
   capability.
6. **The box cannot resolve a conflict in a protected path.** Names in `SANDBOX_STUB_NAMES` are read-only in the box,
   whatever the role's write scope. Path-limited roles also have `s.session.writeScope` (`outsideScope`,
   `sandbox/write-scope.ts:187`).

## Options

### A. Where the allow/refuse decision is made

| Option | Pros | Cons |
|---|---|---|
| **A1. Server decides at claim; `prepare.updateBranchCommand` carries it (chosen)** | Same predicates as GWP-845 (`keepsReviewed`, stack, `worktree_card_id`) in one place. No extra round trip. | Frozen at claim time. That is fine: a verdict is never given while a build shift runs. |
| A2. Runner asks the server through an RPC | Always fresh. | A new server RPC and a fallback for an older server. It duplicates the claim logic. |
| A3. Runner decides alone | No server change. | It cannot know the classic verdict. |
| A4. Reuse `prepare.updateBranch` (present means allowed) | No new field. | It is absent when the pre-shift rebase ran, and it gives no refusal reason, so AC5's clear message would be impossible. It also mixes two meanings. |

### B. Conflict handling

| Option | Pros | Cons |
|---|---|---|
| B1. Report only | Simplest. | The builder has no tool to resolve the conflict, and the GWP-845 conflict note would still say to `git merge` in the box. |
| **B2. Report by default (`mergeWorkingIntoCard`), `--resolve` (`mergeMainIntoCard` leave path) and `--abort` (chosen)** | Two existing functions, no new sync code. `--resolve` has the runner write every non-conflicting file, so the box only edits conflicted files, which are checked to be writable first. `--abort` gives a safe way out of any half-done merge or rebase, including one the builder started in the box. | `aom git verify-merge` must be opened to the builder for this case. |
| B3. Rebase | Linear history. | It rewrites the builder's commits mid-session. |

## Recommendation and design

Build **A1 + B2**: `aom git update-branch [--resolve | --abort]`, rpc `git.update_branch`.

### Protocol (`packages/shared/src/protocol/runner.ts`)

Next to GWP-845's `updateBranch` in `ShiftStartSchema.prepare`:

```ts
/**
 * `aom git update-branch` in this shift (bring the card branch up to date with origin's `workingBranch` during the
 * shift, by the runner, outside the box). Absent (an older server): the command is not available and the instructions
 * do not name it. Ignored by older runners. `refused`: the command answers with the reason (stacked, reviewed, stage;
 * any other value is refused too, with a generic message).
 */
updateBranchCommand: z
  .object({ workingBranch: z.string().max(250), refused: z.string().max(40).optional() })
  .optional(),
```

`refused` is a string, not an enum, so a future reason cannot make an older runner reject the whole `shift.start`. There
is no capability string (finding 5). This is a change from the first design, which had `update-branch:1`.

### Server

- `apps/server/src/dispatcher/claim.ts`:
  - Add `updateBranchCommand?: { workingBranch: string; refused?: 'stacked' | 'reviewed' | 'stage' }` to `ClaimResult`,
    next to `updateBranch`.
  - Compute it right after GWP-845's `updateBranch`, when `worktree && !worktree.readOnly`:
    - `'stacked'` when `worktree.stack || card.worktree_card_id`;
    - else `'reviewed'` when `keepsReviewed`;
    - else `'stage'` when `card.stage !== 'build'` (the architect has `merge-main`; review, test and finalize do not move
      the branch; follow GWP-845's `card.stage === 'build'` test, not `claimRole`);
    - else no `refused`.

    It does **not** depend on `rebase`: a build whose pre-shift rebase ran may still update mid-shift.
  - Return it with `...(updateBranchCommand ? { updateBranchCommand } : {})`.
- `apps/server/src/runner-gateway/brief.ts` `buildShiftStart` (`:1372`): add
  `...(claim.updateBranchCommand ? { updateBranchCommand: claim.updateBranchCommand } : {})`.
- Tests: extend `apps/server/test/update-branch-claim.test.ts`. A first build and a rework give `{ workingBranch }`. A
  stacked card and a `worktree_card_id` child give `refused: 'stacked'`. A review claim gives `'stage'`. A classic card
  with `reviewed_sha` in a post-review stage gives `'reviewed'`. A lean card gives no `'reviewed'`. A build with the
  pre-shift rebase still gives the field.

### Runner git (`apps/runner/src/git/update-branch.ts`, extend the GWP-845 file)

- `mergeWorkingIntoCard` gains an optional `reflogReason?: string`. The default stays
  `(before the build shift)`; the command passes `(aom git update-branch)`.
- Export `undoMerge` from `sync-main.ts`. It verifies HEAD, `MERGE_HEAD`, unmerged files and a clean tracked tree.
- New `updateBranchInShift(ctx, mode)`, returning `GitReply` like `architect-git.ts`:
  - `mode: 'update'` calls `mergeWorkingIntoCard(wt, { workingBranch, commitAs, postAs, auth, signOff, reflogReason })`
    and maps the outcome:
    - `up_to_date`: "The card branch already contains origin's `<working>` (`<tip7>`): nothing to do." No commit.
    - `merged`: "Brought the card branch up to date with origin's `<working>` (`<tip7>`): moved from `<from7>` to
      `<to7>`."
    - `conflict`: "Merging origin's `<working>` (`<tip7>`) conflicts in: a, b. Nothing was changed: the branch is still
      on `<from7>` and the work copy is as it was." Then one of two follow-ups:
      - all files writable in the box: "To resolve it run `aom git update-branch --resolve`."
      - some files not writable (`boxCannotWrite`): "You cannot edit <files> in this box, so this conflict cannot be
        resolved in this shift. Carry on on the branch as it is and say so in your handoff note."
    - `failed`: the reason, `ok: false`. When the reason is a merge or rebase in progress, add "`aom git update-branch
      --abort` undoes it". When it is dirty tracked files, add "commit your work first".
  - `mode: 'resolve'`:
    1. Run the same precondition checks first: `rebaseInProgress`, `mergeInProgress` and `dirtyTreeText`, all already
       exported.
    2. In `withWorktreeHeld(wt, 'update', ...)`, call `mergeMainIntoCard(wt, { mainBranch: working, baseBranch:
       working, ref, commitAs, postAs, auth, signOff, scopeCheck: boxCannotWrite })`.
    3. Map the outcome:
       - `up_to_date` and `merged_into_card`: as above (`merged_into_card` gives `commit` and `main`).
       - `conflict_in_card`: "The merge is started and conflicts in: … Fix them (keep both sides' intent), `git add`
         them, `git commit --no-edit`, then `aom git verify-merge`. `aom git update-branch --abort` undoes it."
       - `aborted_out_of_scope`: the not-writable text above.
       - `{ error }`: passed through as `ok: false`.
  - `abortUpdate(wt)`:
    - With `MERGE_HEAD` set: `undoMerge(wt, HEAD)`.
    - With a rebase in progress: `abortInProgress(wt)` (`rebase.ts:118`), then the same checks as `undoMerge`.
    - With nothing in progress: "nothing to undo".
    - It never resets, cleans or deletes untracked files. If GWP-847 lands a helper that removes files a failed rebase
      or merge left behind, call it here.
  - `boxCannotWrite(files)`: files whose first path segment is in `SANDBOX_STUB_NAMES`, plus
    `outsideScope(wt, writeScope, files)` when the session has a write scope.

### Runner supervisor (`apps/runner/src/shifts/supervisor.ts`)

- **IPC routing** (next to `git.merge_main`):
  - `git.update_branch` goes to a new `this.updateBranchGit(s, params)`.
  - `git.verify_merge` also goes there when the shift is not `investigate*` and `s.inShiftUpdate?.state ===
    'merging'`.
  - Every other case keeps today's `architectGit` route and its refusals.
- **`updateBranchGit` gates**, each with a clear message:
  1. a card shift with `s.worktree`;
  2. `mayCommit` and the `edit` tool;
  3. `msg.prepare.updateBranchCommand` present, else "not available in this shift: the server did not offer it";
  4. `refused`, by value:
     - `stacked`: "This card is built on another card's branch; it is never merged with `<working>` and moves with its
       base card. Work on the branch as it is."
     - `reviewed`: "The review verdict has been given on this card. The reviewed commit is the one that lands, so the
       branch is not updated."
     - `stage`: "`aom git update-branch` is for the build stage."
     - any other value: "not available for this card in this stage".

     Also refuse when `msg.worktree.stack` is set, even with no `refused`.
- **New state** `ActiveShift.inShiftUpdate?: { from: string; target: string; state: 'merging' | 'done' }`. This is a
  new name: `s.branchUpdate` is GWP-845's build-start wire value and is sent in `shift.started`, so the command must not
  overwrite it. Persist `inShiftUpdate` with the shift record next to `mainShas` (the places that persist `baseSha` and
  `mainShas`), so a runner restart keeps it.
- **On a move** (`merged` / `merged_into_card`):
  - push the tip to `s.mainShas`;
  - set `s.baseSha = tip`;
  - set `s.inShiftUpdate = { from, target: tip, state: 'done' }`;
  - `recordBaseTips(s, true)`, `persist(s)`;
  - `addProgress(s, 'status', 'aom git update-branch: moved <old7> → <new7>')`.
- **On `conflict_in_card`:** push the tip to `s.mainShas` (the guard exemption and `verify-merge`'s `startMainSha`),
  set `state: 'merging'`, persist.
- **On `verify-merge` OK:** `state: 'done'`, `s.baseSha = target`, `recordBaseTips`, persist.
- **On `--abort` of the update merge:** drop `target` from `s.mainShas`, clear `s.inShiftUpdate`, persist.
- **Instructions** (`supervisor.ts`, the block that appends `branchUpdateNote` at `:3352`). The offer condition is
  `msg.kind === 'card' && s.worktree && msg.prepare.updateBranchCommand && !msg.prepare.updateBranchCommand.refused &&
  mayCommit && !msg.worktree.stack`. When it holds:
  - append `updateBranchCommandNote(s.worktree.baseBranch)`;
  - and pass the offer to GWP-845's note: `branchUpdateNote(s.branchUpdate, base, { command: true })`.

### Guard (`apps/runner/src/shifts/guard.ts:992`)

- `merge_unresolved` applies to `roleKey === 'builder'` as well as `architect`. The message: "A merge is still in
  progress: finish it (`git add`, `git commit --no-edit`, `aom git verify-merge`) or undo it with `aom git
  update-branch --abort`".
- The end-of-shift leftovers commit already skips a worktree with `MERGE_HEAD`; check that it does so for the builder.
- GWP-847 (in build now) may generalise this to every role. If it lands first, keep its rule.

### CLI (`apps/runner/src/aom/aom-cli.ts`)

- Add `'git update-branch': 0` to the arity table.
- In the `git` verb, `sub === 'update-branch'` takes `--resolve` and `--abort`, which are mutually exclusive (a
  UsageError). It calls `rpc(ctx, 'git.update_branch', { mode: 'update' | 'resolve' | 'abort' })` and prints
  `r.message`. A reply of `{ ok: false }` exits 1, as for `merge-main`.
- Add the command to the usage string and the help.
- It is a plain IPC rpc, so it works on every runtime that runs `aom` in the box.

### Prompt text (`packages/shared/src/prompt/shift-prompt.ts`)

```ts
export function updateBranchCommandNote(base: string): string {
  return [
    '## Bringing the branch up to date',
    `- To bring the card branch up to date with origin's \`${base}\` during this shift, commit your work and run \`aom git update-branch\`. The runner merges it outside your sandbox, so folders that are read-only for you (such as \`scripts/\`) are no problem, and it prints the old and new commit.`,
    `- Use it instead of \`git rebase\` or \`git merge\` with \`${base}\`: those fail in the sandbox on read-only folders and leave half-done files behind.`,
    '- On a conflict nothing is changed and the conflicting files are listed. `aom git update-branch --resolve` starts the merge with only the conflicts left for you: fix them, `git add` them, `git commit --no-edit`, then `aom git verify-merge`. `aom git update-branch --abort` undoes any merge or rebase in progress.',
  ].join('\n');
}
```

GWP-845's `branchUpdateNote(u, base)` gets an optional third parameter `{ command?: boolean }`. With `command`, the
conflict text ends "Resolve the conflict first: run `aom git update-branch --resolve`, fix the conflicted files so both
sides keep their intent, `git add` them, `git commit --no-edit`, `aom git verify-merge`, then do the card's work." Without
it, the text stays as today (`branchUpdateResolveText`). Search for the other callers of `branchUpdateResolveText`; only
`branchUpdateNote` should change.

Role text (`packages/shared/src/roles/builtin.ts`, `BUILDER_CORE_RULES`): append "(when your instructions name `aom git
update-branch`, use it instead)" to the sentence that allows `git rebase`. This is harmless on an older runner, whose
instructions never name the command.

### Docs

- `docs/RUNNER.md`, "The `aom` command (inside a shift)", Builder block: add `aom git update-branch [--resolve |
  --abort]` and a short paragraph covering:
  - the runner merges origin's working branch outside the box, with the same function as the build-start update
    (`mergeWorkingIntoCard`), and `--resolve` uses `mergeMainIntoCard`;
  - up to date, moved (old and new commit), conflict (nothing changed, files listed), `--resolve`, `--abort`;
  - the refusals (stacked, reviewed, stage, no server offer);
  - `prepare.updateBranchCommand`;
  - "use it instead of git rebase or git merge".
- In GWP-845's paragraph "Bring the card branch up to date before a build", add one sentence: during the shift the
  builder can run `aom git update-branch`.
- `git.verify_merge` also serves a builder's `update-branch --resolve`.
- `apps/runner/README.md`, "The `aom` CLI (inside a shift)": add the one line.

### Compatibility (requirement 7)

| Runner | Server | Behaviour |
|---|---|---|
| old | new | The runner strips `prepare.updateBranchCommand`. No note. The prompt is as today (the role text only gains the parenthetical). |
| new | old | No `prepare.updateBranchCommand`: no note, the GWP-845 conflict text is as today, and the command answers "not available in this shift". |
| new | new | As designed. |

## Acceptance criteria → design

| AC | Design | Test (real temporary git repositories) |
|---|---|---|
| 1. One command, prints old and new | `mode: 'update'` → `mergeWorkingIntoCard` `merged` | working branch moved: the branch contains the tip, and the output has both short shas |
| 2. New file in a read-only folder | The merge and the ff-only run in the runner process | the incoming commit adds `scripts/new.sh` (and changes `package.json`): success, file present, reflog says `merge origin's <working> … (aom git update-branch)` |
| 3. Up to date → no commit | `up_to_date` | HEAD unchanged, no new commit, message |
| 4. Conflict → same commit, clean, files printed | `mergeWorkingIntoCard` `conflict` + `restoreAsBefore` | HEAD unchanged, no `MERGE_HEAD`, `git status --porcelain` empty, no new untracked files, files listed. `--resolve`: `MERGE_HEAD` set, files listed. `--abort`: back to clean. A conflict in `scripts/x.sh`: the not-resolvable message, and with `--resolve` the merge is undone (`aborted_out_of_scope`). |
| 5. Refusals | `claim.ts` `updateBranchCommand.refused` + runner messages | server claim tests (stacked, `worktree_card_id`, classic after the verdict, stage, lean); runner tests for each `refused` value, an unknown value and an absent field: message, nothing moved |
| 6. Instructions and RUNNER.md | `updateBranchCommandNote`, `branchUpdateNote(..., { command })`, role text, docs | prompt test: the note names `aom git update-branch` and says not to `git rebase`/`git merge`; the conflict note names `--resolve` |
| 7. Older runner or server → as today | new optional field, runner-added note | prompt test: no field or refused → no note and the conflict text unchanged; the schema test: an unknown `prepare` key is dropped |

Guard test: an update that brings in an E2E spec change, then a handoff, must give no `builder_edited_e2e`.

Regression runs:
- `apps/runner/test/update-branch-supervisor.test.ts` (GWP-845, the default reflog reason stays);
- `sync-main.test.ts`, `architect-shift.test.ts` and `architect-guard.test.ts`;
- `aom-cli-shift-env.test.ts`;
- shared `branch-update.test.ts` and `prompt.test.ts`;
- server `update-branch-claim.test.ts` and the brief tests.

## Risks

- **The guard after a mid-shift move.** Without advancing `s.baseSha`, `builder_edited_e2e` flags `development`'s spec
  changes. A test covers it.
- **Name collisions with GWP-845.** `updateBranch`, `branchUpdate` and `branchUpdateNote` are all taken. The new names
  above keep the build-start wire value and note intact.
- **Moving files under a running session.** The clean-tree check and the compare-and-swap keep this safe. A subagent
  commit in between makes the move fail with "moved while the runner worked on it".
- **A protected name that did not exist at shift start.** The box makes an empty mount-point file at the root. If the
  incoming commits add that folder, the ff-only fails with "untracked … would be overwritten", and `restoreAsBefore`
  leaves things as they were. Not an issue for GWP, where `scripts/` exists.
- **GWP-847 overlap.** It is in build now. The `merge_unresolved` and `--abort` rules must agree with it; this design
  keeps them narrow.
- **Size.** About 300 product lines across shared, server and runner, plus tests (recorded as large).
