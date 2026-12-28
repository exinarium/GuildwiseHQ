# GWP-845: bring the card branch up to date with the working branch when a build starts

## Question

A design can be made before the cards it depends on have landed. The design shift cuts the card branch from the working
branch as it is then. When the dependencies land and the build starts later, nothing moves the branch, so the builder
works without the code the card waited for (GWP-836: shift text said base `96186fec0`, branch still on `0cde6cfa4`;
GWP-835 the same). The builder cannot fix it in the box: `git rebase` / `git merge` fail when the incoming commits add
files in a folder that is read-only there (`scripts/`), and the failed rebase left files that were then committed as
Work in progress.

What has to change so that the runner (outside the box) brings the card branch up to date before a build shift starts,
safely, and how does that stay compatible between runner and server versions?

## Findings

### Where the branch is moved today

| Path | Where decided | When | How | On conflict |
|---|---|---|---|---|
| `prepare.rebase` | `claim.ts` 403-416 | stage `rebaseBefore` (lean pre_review/review, classic test/finalize) or the order re-check (`recheckRebase`, build only) | `rebaseOntoBase` (rebase, or merge when the branch has merge commits), in the runner's private merge repository | the shift is **rejected** (`rebase_conflict`), the card goes to Rework |
| `prepare.syncMain` | `claim.ts` 275-290 | stage `syncMainBefore` **and** `worktree.created` | merges `main` into the **working** branch (and pushes); falls back to merging main into the card branch | architect keeps the conflict; anyone else: aborted |

The build stage (`code-v6.ts` 116-135, `code.ts` v2 217-247) has `syncMainBefore` but no `rebaseBefore`. A build that
reuses the worktree the design made (`created: false`) therefore gets neither: the gap of this card. `syncMain` would
not help anyway: it brings `main` into the working branch, never the working branch into the card branch.

A second gap: a card whose worktree is gone but whose branch still exists in the clone is claimed with `created: true`
(`path === null`), and `ensureWorktree` reuses the old branch ("Card branch already exists"). That branch is just as
stale and is not moved either.

### Building blocks that already exist (runner)

- `apps/runner/src/git/sync-main.ts` `mergeMainIntoCard`: fetches origin's tip by ls-remote (Rule B), ingests the card
  head into the private merge repository (`withMergeRepo`), computes the merge with `mergeTrees` (no worktree touched),
  `commitMerge` with the commit-as identity (`requireCommitIdentity`, sign-off), `bringBack`, then moves the branch by
  compare-and-swap (`moveBranchAt` + `git merge --ff-only`) and records the tip (`recordTip(..., 'merged')`). Only its
  conflict path touches the worktree (`git merge --no-ff`, left in place for the architect). It also refuses when the
  card carries commits that are only on the clone's local base branch (`localOnlyCommits`).
- `apps/runner/src/git/rebase.ts`: `rebaseOntoBase` works in a private worktree and only checks the result out in the
  card worktree when it succeeded; `abortInProgress`, `rebaseInProgress`, `mergeInProgress`, `dirtyTreeText`.
- `apps/runner/src/git/git.ts` `moveBranchAt`: detach, op, compare-and-swap `update-ref`, re-attach; on failure it
  re-attaches at the checked head.
- `apps/runner/src/adapters/sandbox-placeholders.ts` `heldByShift(cwd)`: whether any shift (not the runner's own git
  work) works in the worktree right now; `withWorktreeHeld` registers runner git work.
- `supervisor.ts` 2846-2860: `cardBarrier.waitOthers` waits for the previous committing shift of the card; on timeout
  the shift "started anyway".
- `supervisor.ts` 2913-3004: the pre-shift rebase fills `preShift.base` / `preShift.originHead`, sets `s.rebased`, and
  writes the status line `the runner rebased the card branch onto origin's <base> <sha>: <from> -> <to>`.
- `supervisor.ts` 5623 `startBaseSha`: the "Base commit" of the shift text is `preShift.base` when set, else origin's
  tip read at the start (ls-remote). That is why GWP-836's text named `96186fec0` while the branch was elsewhere: the
  note names origin's tip, not what the branch contains.
- The runner computes every git move **outside** the box (the agent's sandbox is bubblewrap around the agent process
  only), so read-only folders in the box do not matter for anything the runner does itself.

### Protocol facts

- `ShiftStartSchema.prepare` and `ShiftStartedSchema` are plain (non-strict) zod objects: an unknown key is stripped by
  an older runner / server, never an error (`msg()` in `packages/shared/src/protocol/runner.ts` 263).
- `shift.started.worktree.rebased` ("rebased (or merged) onto its base before the shift") makes the server record the
  head move as `CardHeadObserved{source:'rebase'}` (`apps/server/src/commands/shifts.ts` 1642).

### Ledger

- GWP-836 answer (142dfa7e): the branch was fixed by hand with a **merge** of origin/development; "Do not rebase; later
  on use a plain merge of origin/development."
- GWP-360 investigation: no rebase before a post-review shift on a classic card (`keepsReviewedCommit`,
  `POST_REVIEW_STAGES = test, docs, finalize`).

## Options

### Merge or rebase

| | Merge origin's working tip into the card branch | Rebase the card branch onto it |
|---|---|---|
| Card commits (design commit, earlier builds, signed-off, recorded tips) | kept as they are | all rewritten |
| Conflicts | at most once, on the combined change | per replayed commit; again on every later rebase |
| Existing model | `mergeMainIntoCard`, syncMain fallback, ledger GWP-836 | `rebaseOntoBase` |
| Later rebases (review, test, finalize) | the branch now has a merge commit, so `rebaseOntoBase` merges instead (its existing rule, 518-525); the syncMain fallback already produces such branches | unchanged |
| Can fail without touching the worktree | yes: `mergeTrees` gives the conflicted files from the private repository | yes (private worktree), but the existing caller rejects the shift |

**Merge.** It keeps every recorded and reviewed commit, follows the card's instruction ("follow the existing merge the
latest main first behaviour") and the GWP-836 ruling, and a conflict is detected in the private repository without
touching the card worktree.

### Where the decision is made

- **Server only**: the server does not know the git state (whether the branch already contains origin's tip, whether
  another shift holds the worktree on this workstation, whether a rebase is half done there). Not enough.
- **Runner only** (a newer runner always updates build branches): violates "a newer runner that gets no instruction
  does not move the branch on its own", and the runner does not know the workflow rules (classic verdict, stacked base,
  bug children in another card's worktree).
- **Chosen: both, split by what each knows.** The server says *may* (`prepare.updateBranch`, eligibility by card,
  stage and workflow); the runner decides *whether it is needed and safe right now* (behind origin's tip, no other
  shift in the worktree, not resumed, clean tree, no git operation in progress) and does it.

### Capability negotiation

- An optional `prepare.updateBranch` is stripped by an older runner, which then behaves as today (no move).
- An optional `shift.started.branchUpdate` is stripped by an older server; the server never waits for it.
- A newer runner without `prepare.updateBranch` does nothing.

So no capability is needed and none is added (a capability would only add a code path that changes nothing). GWP-846
may add one if the server has to know that the in-shift command exists.

## Recommendation and design

### 1. Shared protocol (`packages/shared/src/protocol/runner.ts`)

In `ShiftStartSchema.prepare`:

```ts
/**
 * GWP-845: before a build shift the runner may bring the card branch up to date with origin's `workingBranch`: a merge,
 * made outside the box, only when the branch does not contain origin's tip. Ignored by older runners.
 */
updateBranch: z.object({ workingBranch: z.string() }).optional(),
```

In `ShiftStartedSchema` (additive):

```ts
/** GWP-845: what the update of `prepare.updateBranch` did (absent: not asked, or an older runner). */
branchUpdate: z
  .object({
    result: z.enum(['merged', 'up_to_date', 'conflict', 'skipped', 'failed']),
    from: z.string().min(7).max(64).optional(),   // the head before
    to: z.string().min(7).max(64).optional(),     // the head after (merged)
    tip: z.string().min(7).max(64).optional(),    // origin's tip that was merged / compared
    files: z.array(z.string().max(500)).max(200).optional(), // conflict
    reason: z.string().max(500).optional(),       // skipped / failed
  })
  .optional(),
```

Add a protocol round-trip test: a `shift.start` with `prepare.updateBranch` parses; a `shift.start` with an unknown
`prepare` key parses and drops it (stands for an older runner); the same for `shift.started.branchUpdate`.

### 2. Server claim (`apps/server/src/dispatcher/claim.ts`)

Add `updateBranch?: { workingBranch: string }` to `ClaimResult`. Compute it after `rebase`, from the same facts:

```ts
const rebase = !worktree?.stack && (recheckRebase || (...existing...));
// GWP-845: a build on a card branch made earlier (a design before the dependencies landed, a rework, a branch left in
// the clone) is brought up to date with origin's working branch by the runner before the session, by a merge. Never
// for a stacked card or one in another card's worktree, never when the pre-shift rebase already runs, never on a
// classic card whose reviewed commit must stay (the stage rule of GWP-360).
const classicKeep = !!(wf && isClassicVerdictWorkflow(wf.definition) && card.reviewed_sha && POST_REVIEW_STAGES.has(card.stage));
const updateBranch =
  card.stage === 'build' && worktree && !worktree.readOnly && !worktree.stack && !card.worktree_card_id &&
  !rebase && !classicKeep
    ? { workingBranch: worktree.baseBranch }
    : undefined;
```

- Send it for `created` claims too: when the branch is new the runner finds it up to date and does nothing; when the
  clone still held the branch (worktree cleaned up since the design) it is brought up to date as well.
- Do not touch the `rebase` and `syncMain` expressions (constraint: existing paths unchanged).
- Return `...(updateBranch ? { updateBranch } : {})`.
- A running session of the card: the claim already requires `status='queued' AND claim_id IS NULL`, and the @mention
  work hold returns null; the runner checks the rest (below).

`apps/server/src/runner-gateway/brief.ts` `buildShiftStart`: `...(claim.updateBranch ? { updateBranch: claim.updateBranch } : {})`
in `prepare`.

`apps/server/src/commands/shifts.ts` (`shift.started` handler): no new dependency. When `branchUpdate.result ===
'conflict'` add one system card message: "The card branch could not be brought up to date with origin's <working>
<tip7>: the merge conflicts in <files>. The branch was left at <from7>; the builder resolves the conflict first." Absent
field: as today. `worktree.rebased` is set by the runner on a merge (below), so the head move is recorded as `rebase`
like the existing pre-shift merge.

### 3. Runner git (`apps/runner/src/git/update-branch.ts`, new; reused by GWP-846)

```ts
export type BranchUpdateOutcome =
  | { result: 'up_to_date'; tip: string; originHead: string | null }
  | { result: 'merged'; from: string; to: string; tip: string; originHead: string | null }
  | { result: 'conflict'; from: string; tip: string; files: string[] }
  | { result: 'failed'; reason: string };

export async function mergeWorkingIntoCard(worktree: string, opts: {
  workingBranch: string; ref: string; commitAs?: CommitAs | null; postAs?: BoundPostAs | null;
  auth?: GitAuth; signOff?: boolean;
}): Promise<BranchUpdateOutcome>
```

Steps (all in the runner process, never in the box), wrapped in `withWorktreeHeld(worktree, 'update', ...)`:

1. `isSafeGitRef(workingBranch)`, a remote exists, HEAD is on a branch (`symbolic-ref`), else `failed`.
2. Preconditions, else `failed` with a reason, nothing touched: no rebase or merge in progress (`rebaseInProgress`,
   `mergeInProgress`; export `rebaseInProgress` from `rebase.ts`), no tracked change (`dirtyTreeText`, export it), no
   unmerged path. Record the untracked set (`git ls-files --others --exclude-standard -z`) for the postcondition.
3. Fetch the clone's `origin/<working>` (as `rebaseOntoBaseUnheld` does) and, in `withMergeRepo`, `fetchOrigin` +
   `originRefsIn(mr, [working])` (one ls-remote: the Rule B tip and origin's default branch). No tip: `failed`.
4. Ingest the head; `isAncestorIn(mr, tip, head)` → `up_to_date` (no commit, nothing moved).
5. Local-only commits (`localOnlyCommits(worktree, head, tip, [working])`): `failed` with `localOnlyRefusal` (the
   handoff's `dropLocalOnlyAtHandoff` deals with them; never merge them in).
6. `mergeTrees(mr, head, tip)`: `conflict` → return the files. **Nothing is brought into the card worktree**: no
   `git merge` there, no MERGE_HEAD, no markers, no new files. `error` → `failed`.
7. Clean: `requireCommitIdentity(worktree, commitAs, postAs)` → `commitMerge(mr, { tree, parents: [head, tip],
   message: \`Merge ${working} into the card branch\`, signOff, env })`, `bringBack`, `moveBranchAt(worktree, branch,
   head, \`merge origin's ${working} ${tip7} into the card branch (before the build shift)\`, () => git(worktree,
   ['merge', '--ff-only', result]))`, `recordTip(..., 'merged')` when the head was the latest record. `merged`.
8. Postcondition on every non-`merged` exit after step 2, and when `moveBranchAt` failed: HEAD is `head` and on the
   branch, no MERGE_HEAD / rebase dir, `git status --porcelain --untracked-files=no` empty, and the untracked set is the
   one recorded in step 2. If a failed checkout left files that the merge result adds (paths of `git diff --name-only
   --diff-filter=A head result` that were not untracked before), remove exactly those and restore tracked files with
   `git checkout -- .` (safe: step 2 proved the tree was clean). Never `reset --hard`, `clean` or `stash` beyond that.
   If the postcondition still fails: `failed` with what is left (the shift still starts; the reason is in the text).
9. `AppIdentityError` / `NoCommitIdentityError`: `failed` with the identity text (no merge under another identity; the
   shift is **not** rejected, unlike syncMain, because the build can go ahead on the old branch).

Share the clean-merge part with `mergeMainIntoCard` (extract a small helper for steps 6-7 if it stays readable;
`mergeMainIntoCard`'s own conflict behaviour for the architect must not change).

### 4. Runner supervisor (`apps/runner/src/shifts/supervisor.ts`, around 2913-3004)

Inside the existing `try` after `ensureWorktree`, as an `else` of the `msg.prepare.rebase` block (the rebase wins):

```ts
} else if (msg.prepare.updateBranch && !s.resumed && !msg.worktree.stack) {
  const why = this.branchUpdateSkip(s, waited);   // 'another shift works in this worktree' | 'the previous shift
                                                  // of the card was still ending' | 'a repair is running' | null
  if (why) s.branchUpdate = { result: 'skipped', reason: why };
  else {
    const r = await mergeWorkingIntoCard(s.worktree.path, { workingBranch: msg.prepare.updateBranch.workingBranch, ... });
    s.branchUpdate = toWire(r);
    if (r.result === 'merged' || r.result === 'up_to_date') { preShift.base = r.tip; preShift.originHead = r.originHead; }
    if (r.result === 'merged') { s.rebased = true; preShift.moved = { from: r.from, to: r.to }; }
  }
}
```

- Skip conditions: `s.resumed` (a shift resumed after a runner restart), `msg.worktree.stack`, `waited === 'timeout'`
  from the card barrier, `heldByShift(path)` (any other shift in this worktree), `repairHolds(path)`. A continued Claude
  session (`resumeSessionId`) is not a resumed shift: the agent is not running, and the text tells it the branch moved.
- `preShift.base` makes `startBaseSha` return the tip that was merged, so the "Base commit" note names a commit the
  branch really contains (no second ls-remote that could see a newer tip).
- The existing status line covers the move; reword it for a merge: `the runner merged origin's <base> <tip7> into the
  card branch: <from7> -> <to7>` (keep the rebase wording for the rebase path).
- `shift.started`: `...(s.branchUpdate ? { branchUpdate: s.branchUpdate } : {})` next to `syncMain`; `rebased: true`
  on a merge (already sent from `s.rebased`).
- `s.branchUpdate` joins the persisted shift record only if the record already persists `syncMain` the same way;
  a resumed shift never re-runs the update.
- A failure never rejects the shift; a `WARN` log line for `failed` and `conflict`.

### 5. Shift text (`packages/shared/src/prompt/shift-prompt.ts`)

New `branchUpdateNote(u, base)` next to `baseCommitNote`, appended to `texts.prompt` for card shifts where
`mainSyncNote` is appended (supervisor 3307):

- `merged`: `## Branch brought up to date` / `Before this shift the runner merged origin's \`<base>\` (\`<tip7>\`) into
  your card branch: \`<from7>\` -> \`<to7>\`. The code that landed on \`<base>\` since your branch was cut is in it now;
  read the changes that touch your card before you build on them.`
- `conflict`: `## Your branch is behind origin's \`<base>\`` / `Merging origin's \`<base>\` (\`<tip7>\`) into your card
  branch conflicts in: <files>. The runner left the branch as it was (\`<from7>\`), with nothing half done. Resolve it
  first: merge \`<tip7>\` into the branch, fix the conflicted files so both sides keep their intent, commit the merge,
  then do the card's work.` (GWP-846 changes the "merge" sentence to name its command; keep the sentence in one place.)
- `failed`: one line, `The runner could not bring your branch up to date with origin's <base>: <reason>.`
- `up_to_date`, `skipped`: no text (AC "no 'branch moved' line").

### 6. Docs

`docs/RUNNER.md`, after "Merge latest main first" (4280-4286): a "Bring the card branch up to date before a build"
bullet (`git/update-branch.ts`, `prepare.updateBranch`, the skip list, merge in the private repository, conflict
leaves the branch and the worktree untouched, `shift.started.branchUpdate`). One line in the claim section of
`docs/ARCHITECTURE.md` if it lists the `prepare` fields.

## Acceptance criteria to design

| AC | Design | Test |
|---|---|---|
| 1 first build after an earlier design sees the dependency | claim sends `updateBranch` for build (reuse and created); runner merges origin's tip before the session (step 7, before `startSha`) | runner: card branch cut, then a commit lands on origin's working branch, build shift with `updateBranch`: the scripted session sees the file, head contains the tip, text names `<from> -> <to>`; server: build claim with `created:false` has `updateBranch` |
| 2 rework build | same rule, `card.stage === 'build'` on any round | server: claim after a send-back to build has `updateBranch`; runner case 9 |
| 3 outside the box, read-only folder | the merge is made by the runner process in the private repository and checked out by `git merge --ff-only` from the runner | runner: the incoming commit adds `scripts/new.mjs`; the update succeeds and the file is in the worktree when the scripted session starts |
| 4 already contains the tip | step 4 `up_to_date` | runner: head and commit count unchanged, no "Branch brought up to date" in the prompt |
| 5 skip list | server: stack, `worktree_card_id`, readOnly, classic post-review, rebase; runner: resumed, barrier timeout, `heldByShift`, repair | server: stacked (extend `build-ahead-stack`/`brief-stack`), bug child, classic card in test with `reviewed_sha`, order re-check (rebase wins); runner: resumed shift, another shift holding the worktree; each asserts the head equals the head before |
| 6 conflict | step 6 returns files, worktree untouched; postcondition; shift starts | runner: same line changed on both sides: shift starts, head unchanged, no MERGE_HEAD, no markers, `git status --porcelain` empty (also untracked), prompt lists the file and "Resolve it first" |
| 7 moved text and base commit | `preShift.moved`, `branchUpdateNote`, `preShift.base = tip` | runner: prompt has old/new short hashes; the "Base commit" sha is an ancestor of (or equal to) HEAD |
| 8 versions | optional fields, non-strict schemas, no capability | shared: parse with an unknown `prepare` key and without `branchUpdate`; runner: `shift.start` without `updateBranch` leaves the stale branch as it is; server: `shift.started` without `branchUpdate` handled as today |

Regression suites to run: `claim-race`, `work-ref-branch`, `rework-previous-builder`, `brief-stack`,
`build-ahead-stack`, `dependency-kind` (the claim `rebase` expectations), runner `sync-main`, `rebase`,
`gate-fixes-4-supervisor` (base commit), shared protocol tests. The runner harness (`test/harness.ts`,
`fixtures.ts makeShiftStart`, `ScriptedAdapter`) already drives real temporary repositories (see
`gate-fixes-4-supervisor.test.ts` `runShift({ stage, rebase })`); add `updateBranch` to the fixture.

## Risks

- **Merge commits in card branches**: later `rebaseOntoBase` calls merge instead of rebasing such a branch (existing
  rule); the syncMain fallback already creates these branches, so landing handles them.
- **Owner approval / verdict carries**: a merged head changes code paths since an earlier approval; at the build stage
  the build lapses them anyway, and the move is recorded as `rebase` as the existing pre-shift merge does.
- **Repeated conflicts**: each build claim tries again and finds the same conflict; harmless (nothing changes, the note
  repeats) until the builder resolves it (GWP-846 gives the command).
- **Half-done checkout**: the precondition (clean tracked tree) plus the postcondition of step 8 keep AC 6 on this
  path; general leftover handling stays with GWP-847.
- Size: shared protocol, server claim and shift handling, a new runner git module, supervisor wiring, prompt text,
  docs and tests in three packages: well over 200 changed lines.

## Order in the group

GWP-846 (the in-shift command) builds after this card and reuses `mergeWorkingIntoCard` and `branchUpdateNote`'s
conflict sentence; GWP-847 (no half-done rebase or merge files committed as Work in progress) is independent of this
code path but touches the same supervisor start and end handling.
