# GWP-612 Build ahead: build 'needs the code' cards on the other card's branch after it passes review

Design for the owner's approval (design gate). Repository GuildwiseHQ, target branch `development`
(apps/server, apps/runner, packages/shared). Builds on GWP-611 (dependency kind), which has landed (merge
`378298c96`). Revision 2 (assumption review against the landed GWP-611 code, and the owner's note of 2026-12-24):
see section 9 for what changed and why; section 5.11 is new.

## 1. The question

Today a card waits for every dependency to land before any stage except planning and design. With a
'needs the code' dependency, card B should be built on card A's branch as soon as A has passed review, stay up to
date with A, be checked again whenever A changes, be rebased onto the working branch when A lands, and never land
before A or with untested code of A. Chains (A <- B <- C) must work. What does the runner and the server need, and
what is the rule for several open 'needs the code' dependencies?

Owner's addition (2026-12-24): Ada's order actions (`depend-add`, `depend-change`, `draft-cards`) take the kind, and
an undo restores the kind as it was. The default stays 'needs the code'.

## 2. Findings (how the code works today)

Server
- `apps/server/src/dispatcher/candidates.ts` `CANDIDATES_SQL`: one `NOT EXISTS (card_dependencies ... AND NOT landedSql(dc))`
  clause holds every stage except planning (and design while it would cut a branch). Since GWP-611 the clause also
  carries `holdsAtStageSql('d','c')` (an 'only the order' dependency holds only at Finalize, on a workflow that can
  build ahead). `isCandidate()` reuses the same SQL inside the claim transaction, so a gate written there is also the
  claim guard. `dependencyHoldsStage` (dependencies.ts) is the TS mirror used by the board's verdict.
- GWP-611 (landed): `card_dependencies.kind text NOT NULL DEFAULT 'code' CHECK (kind IN ('code','order'))`;
  shared `DependencyKind = 'code' | 'order'`, `dependencyKindOf()` (anything unknown is 'code'). `actsAsSql(d,c)` /
  `DependencyState.actsAs`: an 'order' dependency acts as 'code' on a workflow that cannot build ahead
  (`orderBuildsAhead`: a Finalize stage and every review stage `rebaseBefore`). `cards.landed_at` is stamped by the
  projection the first time a card counts as landed.
- GWP-611's merge gate is not only a dispatch gate: `orderGate()` / `orderGateRefusal()` (finalize.ts) refuse every
  landing path (`queueExecute`, `requestFinalize`, `resolveLargeMergeIn`, `resolveRequirementGapIn`) while any
  dependency has not landed, or when one landed with code after the card was last verified
  (`orderRecheckDueSql`, `lastVerifiedSql` = latest review approval or build handoff, measured at its shift start).
  `orderGatePass` (dispatcher tick) sends such a card from Finalize back to Build (`DependencyRecheckDue`), and the
  claim then rebases that build onto the working branch (`recheckRebase` in claim.ts). Any kind counts for the
  re-check, also 'code'.
- `dispatcher/dependencies.ts` `landedSql`: done, cancelled, or `merged_into_working_at` set. Cancelled counts as landed.
- `dispatcher/claim.ts` builds the `WorktreeClaim` (base branch = working branch, `created` when the card has no
  worktree yet), decides `rebase` (stage `rebaseBefore`: `pre_review` and `review` in code v6..v9, or GWP-611's
  `recheckRebase`) and `syncMain`.
- Verdict binding (`commands/verdict-binding.ts`, `commands/shifts.ts` `leanHeadEvents`): the server keeps
  `head_sha`, `reviewed_sha`, `tested_sha`, `tested_head_sha`. A head move observed at a shift start is carried
  (verdicts re-pinned) when only allowed paths changed, else the card goes back (review lapsed -> Build, test lapsed
  -> Test). A move with "no file changed" keeps every verdict.
- Rebase conflicts: runner rejects the shift with `rebase_conflict` + files -> `RebaseConflict` (card to Build,
  `realConflict` makes the build pass free in `stop-loss.ts`) + `cardConflictAttemptEvents` (DevOps merges the base
  into a `conflict/<ref>-aN` branch, max 2 attempts, then a desk item).
- Runner commands (`RunnerCommandNameSchema`, e.g. `finalize.execute`) carry deterministic runner work with no agent.
- The dispatcher tick runs idempotent passes (`phasePass`, `orderGatePass`, `regressionLoopPass`, ...).
- Ada's order actions (`ceo/actions13.ts` `depend-add|change|remove`, `ceo/actions3.ts` `draft-cards`) go through
  `changeCardOrderIn` (card-order.ts) without a kind, so every order Ada writes is 'code'. Their undo
  (`depend-restore`, `ceo/undo-commands.ts` `restoreCardOrder`, precondition in `ceo/commands.ts`) restores the set of
  prerequisites only: a re-added order comes back as 'code', a changed kind is not restored. `changeCardOrderIn`
  takes `kinds` for added orders; `changeOrderKindIn` changes the kind of an existing order (GWP-611). `aom ceo act`
  passes flags through generically (`ceoParams`), so no runner change is needed for new action parameters.

Runner
- `git/worktrees.ts` `ensureWorktreeLocked`: a new card branch starts at origin's tip of the working branch (Rule B,
  ls-remote sha) via `addWorktreeOnBranch(repo, branch, path, startSha)`; the start is recorded (`recordTip ... 'created'`).
- Card branches are local to the card's home workstation (pushed only for a `pr` landing). So B can only be built
  where A's branch is: A's home workstation.
- `git/rebase.ts` `rebaseOntoBase` / `rebaseInPrivate`: computes in the runner's private repository, brings the
  result back by compare-and-swap, records the tip. It already supports `rebase --onto <target> <dropAfter>` (the
  local-only drop) and a merge instead of a rebase when the card branch has merge commits. Conflicts throw
  `RebaseConflictError` and are recorded (`recordCardConflict`).
- `git/completion.ts` `executeCompletion`: Rule D (head = runner's latest record), rebase onto origin's working
  branch, then `merge --no-ff`. So A usually lands with rewritten commits: B cannot rely on A's old shas being in the
  working branch. B must be moved with `rebase --onto <working> <A's old head>`, which is why B's base commit must be recorded.
- Pushable tips (`git/pushable-tips.ts`): the latest trusted tip per branch (shift end, runner moves, verdict).
- Review diff: `git/review-refs.ts` `ReviewRefs { baseSha, label, baseFrom: 'origin'|'recorded' }` is resolved once per
  handoff (`supervisor.ts` ~8259) and shared by the stats, the risk tier and `computeCardDiff` (`<base>...HEAD`). A
  `recorded` base is ingested by sha. This is the one place to point at A's commit.
- Shift guard: `shifts/other-branches.ts` / `guard.ts` `otherBranchViolation` compare other branches' refs at start
  and end. A's commits inside B's branch never move A's branch, so they are not "another card's change". Runner moves
  are journaled (`git/ref-journal.ts`, the `reference-transaction` hook on the runner's own git) and excused. The
  guard's "own work" boundary is `startSha` and `baseSha` (origin's working tip), so A's commits count as B's own in
  `cardHasOwnWork` only (an excuse path, harmless); `baseSha` for a stacked card should be A's commit.
- Handoff checks (`checks/run.ts` `runHandoffChecks`) only run inside a shift at `aom handoff` (builder, tester,
  writer). "Checks run again" therefore means another Build shift.

## 3. Options compared

How B is kept up to date when A changes or lands:

| | A. Restack in the prepare of B's next shift | B. Restack in the prepare of a Build shift only | C. Runner command `card.restack` (chosen) |
|---|---|---|---|
| Who moves B | runner, before whatever stage runs next | runner, before a builder shift | runner, no agent, as soon as A moved |
| Wasted agent work | a tester/reviewer shift is started and killed when the tree changed | every A change costs a builder shift, even when nothing changed | none |
| Identical tree (A landed unchanged, nothing else landed) | verdicts carried | still a full Build/review/test round | verdicts carried, B goes on |
| Conflict | existing path | existing path | existing path |
| B sees the new A code | only when it is dispatched | only at Build | at once |

Several open 'needs the code' dependencies:

| Rule | Effect |
|---|---|
| 1. Exactly one open dependency, else wait (minimum the card allows) | C that names both A and B (B on A) waits until A lands: chains lose most of the gain |
| 2. One open dependency, or several that lie on one stack chain (chosen) | C names A and B, B is built on A: C is built on B (B contains A). Unrelated open dependencies wait as today |
| 3. Combine several branches (octopus merge) | a synthetic base nobody reviewed as a whole; conflicts outside any card; rejected |

Where B lives: on A's home workstation (A's branch is local there). Pushing A's branch to origin under a hidden ref
so other workstations could fetch it is possible later, but it is an outward action on unlanded code and is not
needed for the acceptance criteria: not in this card (follow-up suggestion).

## 4. Recommendation

Option C with rule 2:
1. Stacking happens only when B's card branch is first created at Build. B's branch is cut from A's head at the
   commit A passed review with; `stack_base_card_id`, `stack_base_sha` and `stack_chain` are recorded on B.
2. A stacked B is dispatchable (at Build and the stages up to Docs) only while it is fresh: its recorded base sha is
   A's current head and A has passed review at that head. Finalize never runs for a stacked card.
3. A dispatcher pass finds stale stacked cards that are not running and sends `card.restack` to B's workstation:
   onto A's new head when A changed (and has passed review again), onto the working branch when A landed.
4. The result decides: same tree -> verdicts kept, B goes on; changed tree -> B goes back to Build (free build pass),
   then handoff checks, review and test run again; conflict -> the existing rebase conflict path, B waits in Build.
5. B's review diff, risk stats, changed paths and the guard's base use A's commit as base, so only B's own changes show.
6. The stacked-card landing refusal joins GWP-611's `orderGate` (one gate on every landing path), and a tree-same
   restack onto the working branch counts as a verification for GWP-611's re-check, so B is not sent back twice.
7. Ada's order actions take the kind; their undo restores the kind (5.11).

## 5. Design

### 5.1 Terms
- Needs-code dependency (stack base candidate): `d.kind = 'code'` (GWP-611's column; NOT NULL, default 'code').
  An 'order' dependency is never a stack base, also where it acts as 'code' (a workflow that cannot build ahead):
  there it simply holds the card as today.
- Holding dependency of c: an open (not landed) dependency `d` with `holdsAtStageSql('d','c')` (GWP-611).
- Stacked card: a card whose branch was cut from another card's branch (its base card) and is not yet rebased onto
  the working branch. `stack_base_card_id` set.
- Passed review (base card X): `X.status <> 'cancelled' AND X.reviewed_sha IS NOT NULL AND X.reviewed_sha = X.head_sha
  AND X.stage = ANY(PASSED_REVIEW_STAGES)` with `PASSED_REVIEW_STAGES = ['owner_approval','test_deploy','test','docs','finalize']`.
  (A large card's first approval sets `reviewed_sha` while it stays in `review`: excluded by the stage list. A tester's
  spec commits move A's head only at A's next shift start, where the carry re-pins `reviewed_sha`; until then B is built
  on the reviewed commit and is restacked when A's head moves.)
- Target of a stacked card B with base A:
  - A landed (`merged_into_working_at` set or `status = 'done'`): `working` (rebase onto the working branch, unstack).
  - A cancelled: none, B is held (GWP-613: Ada decides; see 5.9).
  - A passed review: `A.head_sha`.
  - otherwise (A back in Build/Review): none, B waits.
- Fresh: target is `A.head_sha` and `B.stack_base_sha = A.head_sha` and no restack is pending.
- Build-ahead stages (shared constant `BUILD_AHEAD_STAGES = ['build','pre_review','review','merge_review','test','docs']`):
  the agent stages a stacked card may work. A stage not in the list keeps today's wait-until-landed (safe default for
  new stages); a unit test asserts the list covers every agent stage between `build` and `finalize` of code v6..v9.

### 5.2 Data model (server)

Migration (next number in apps/server/migrations, after 3072):
```sql
ALTER TABLE cards
  ADD COLUMN IF NOT EXISTS stack_base_card_id uuid REFERENCES cards(id),
  ADD COLUMN IF NOT EXISTS stack_base_sha text,
  ADD COLUMN IF NOT EXISTS stack_chain uuid[] NOT NULL DEFAULT '{}',   -- base card, then its own chain (for rule 2)
  ADD COLUMN IF NOT EXISTS stacked_at timestamptz,
  ADD COLUMN IF NOT EXISTS stack_restack_pending_at timestamptz,       -- a card.restack command is out
  ADD COLUMN IF NOT EXISTS stack_conflict_onto text,                   -- target of a conflicted restack: a sha, or 'working'
  ADD COLUMN IF NOT EXISTS stack_verified_at timestamptz;              -- request time of the last tree-same restack onto the working branch
CREATE INDEX IF NOT EXISTS cards_stack_base_idx ON cards (stack_base_card_id) WHERE stack_base_card_id IS NOT NULL;
```
Existing cards: all NULL, nothing changes for them. GWP-611's `landed_at` is a stamp on the dependency side and is
reused for the re-check (5.8); it is not a base or waiting-since field, so `stacked_at` stays.

Events (packages/shared event schema, closed set; projections in `projections/cards.ts`):
- `CardStacked { cardId, baseCardId, baseSha, chain }`: appended at `shift.started` when the runner confirms the branch
  was created from (or verified to contain) `baseSha`. Sets the four stack columns.
- `CardRestackRequested { cardId, baseCardId, from, onto: { sha } | { working: true }, reason: 'base_moved'|'base_landed' }`:
  sets `stack_restack_pending_at`.
- `CardRestacked { cardId, baseCardId, from, onto: { sha } | { working: string }, headFrom, headTo, treeSame, recheck, requestedAt }`:
  `onto.sha` -> `stack_base_sha = sha`, `stack_chain = [base] ++ base.stack_chain`; `onto.working` -> stack columns
  cleared (unstacked; the history stays in the event), and when `treeSame` also `stack_verified_at = requestedAt`;
  clears pending and `stack_conflict_onto`. `recheck: true` moves the card to `build` (`rework_round` unchanged;
  counted as a free build pass, like `realConflict`).
- `RebaseConflict` gains optional `stack: { baseCardId, onto }`: the projection also sets `stack_conflict_onto` and
  clears pending.
- `CardRestackFailed { cardId, reason, detail }` (not a conflict: base not trusted, card branch does not contain its
  base, git failure): clears pending, sets `retry_after` with the existing back-off; a note on the card.
- Handoff (`ReviewRequested`) gains optional `stackBaseSha` / `unstackedTo` (see 5.6): projection records it.
- The new types join `TRIGGER_TYPES` in dispatcher.ts where they can make a card workable (`CardRestacked`,
  `CardRestackFailed`), as GWP-611 did for `DependencyRecheckDue`.

API/shared type `CardStack { baseCardId, baseRef, baseBranch, baseSha, chain, since, state }` on the card read model
(`queries/cards.ts`), and in `aom card facts` (`commands/card-facts.ts`): "built on GWP-A at <sha> since <time>".
`state` (`fresh | updating | waiting_for_review | conflict | base_cancelled | waiting_for_landing`) comes from one
TS function `stackState(card, base)` in `dispatcher/stack.ts`; GWP-613 renders it as the wait reason. Where it needs
the dependency, it reads `DependencyState.kind` / `actsAs` (GWP-611).

### 5.3 Dispatch gate (server, `apps/server/src/dispatcher/stack.ts`, used by `candidates.ts`)

SQL helpers, all pure strings like `landedSql`:
- `needsCodeSql('d')`: `d.kind = 'code'` (GWP-611's column is NOT NULL with default 'code'; no COALESCE).
- `passedReviewSql('x')`: as 5.1.
- `stackTopSql('c')`: the open dependency T of c with `needsCodeSql` such that every other holding dependency o of c
  (`NOT landedSql(oc) AND holdsAtStageSql('o','c')`) has `o.depends_on_card_id = ANY(T.stack_chain)`; NULL when none
  (rule 2). An 'only the order' dependency that does not hold the card at its stage is ignored here, as everywhere.
- `stackFreshSql('c')`: `c.stack_base_card_id IS NULL OR EXISTS (SELECT 1 FROM cards sb WHERE sb.id = c.stack_base_card_id
  AND NOT landedSql(sb) AND passedReviewSql(sb) AND c.stack_base_sha = sb.head_sha) AND c.stack_restack_pending_at IS NULL`,
  or (Build only) `c.stack_conflict_onto = sb.head_sha` / `= 'working'` with sb landed (the conflict build that resolves it).
- `stackExemptSql('d','dc','c')`: the build-ahead exception below, for use inside the dependency clause.

Changes to `CANDIDATES_SQL`:
1. Dependency clause: inside the existing `NOT EXISTS (... AND holdsAtStageSql('d','c') ... AND NOT landedSql(dc) ...)`
   add `AND NOT ${stackExemptSql('d','dc','c')}`, next to GWP-611's `holdsAtStageSql`. A not-landed dependency `dc`
   no longer holds the card when `c.stage = ANY(BUILD_AHEAD_STAGES)` and either
   - c is stacked and `dc` is its base card or in `c.stack_chain` (freshness is checked by clause 2), or
   - c is not stacked, has no worktree (`worktree_path IS NULL AND worktree_card_id IS NULL`), `c.stage = 'build'`,
     T = `stackTopSql(c)` exists, `dc.id = T OR dc.id = ANY(T.stack_chain)`, `passedReviewSql(T)`,
     `T.home_workstation_id = $6` and the workstation has `STACK_CAPABILITY` (`'stack:1'`).
   Every other case is today's rule. GWP-611's 'only the order' branch (`holdsAtStageSql`) is untouched.
   The TS mirror `dependencyHoldsStage` (dependencies.ts, used by the board's verdict in workability.ts) takes the
   same exception (a `stackExempt` flag computed by `stack.ts`); "change both together" holds for this rule too.
2. New clause: `AND (c.stack_base_card_id IS NULL OR (c.stage <> 'finalize' AND (c.stage <> ALL(BUILD_AHEAD_STAGES) OR stackFreshSql(c))))`.
   A stacked card never reaches Finalize dispatch; a stale one waits for its restack.
3. `eligibility()` gets a `stackHome` part (used by workability too): when the card would be stacked now, the agent's
   workstation must be T's home. `placementReason` says "the base card GWP-A's branch is on workstation X, which has no
   eligible builder" (GWP-613 adds the dependency wait wording).

A card that already has its own branch (built before a dependency was added) is never stacked later: it waits as today.

### 5.4 Claim and brief (server)

`dispatcher/claim.ts`, when `stage.id = 'build'`, the card has no worktree, and T exists and has passed review (the
candidate SQL already proved it; re-read T inside the transaction):
- `worktree.stack = { baseCardId: T.id, baseCardRef: T.ref, baseBranch: T.branch_name, baseSha: T.head_sha }`,
  `homeWorkstationId = T.home_workstation_id` (= the agent's workstation), no `syncMain`.
- Every claim of a stacked card: `rebase: false`, and this wins over GWP-611's `recheckRebase` and the stage's
  `rebaseBefore` (`rebase: stacked ? false : recheckRebase || ...`): a working-branch rebase would copy A's commits
  onto the working branch. `worktree.stack` comes from the card's stack columns, so the runner verifies and measures
  against it.
- Conflict build (`stack_conflict_onto` set): `worktree.stack.baseSha = <target sha>` (or `landed: true` for 'working').
- `CardClaimed.worktree` carries the stack intent; the stack is recorded only when the runner confirms (5.5).

`runner-gateway/brief.ts`: a "Built ahead" section for every role on a stacked card: "This card is built on GWP-A's
branch at <sha> (passed review, not landed). Your review diff and the guard count only the commits after it. Do not
move or commit on GWP-A's branch. If GWP-A changes, the runner updates this branch and the card is checked again."
For a conflict build: "Merge GWP-A's commit <sha> (or origin/<working> after GWP-A landed) into this branch, resolve,
run the checks, hand off." `queueExecute` adds `stack` to the finalize payload when stacked (5.9).

Shared protocol (`packages/shared/src/protocol/runner.ts`):
```ts
WorktreeSpecSchema.extend({ stack: z.object({
  baseCardRef: z.string(), baseBranch: z.string(), baseSha: Sha,
  landed: z.boolean().optional(),            // base card landed: contain origin/<working> instead (conflict build)
}).optional() })
// shift.started.worktree: stackedOn?: Sha        (runner verified the branch contains / was cut from baseSha)
// shift.report (build handoff): stackBaseSha?: Sha | unstackedTo?: Sha
STACK_CAPABILITY = 'stack:1'                   // announced by runners that implement 5.5 to 5.8
```

### 5.5 Runner: create B from A (`git/worktrees.ts`)

`ensureWorktreeLocked` with `spec.stack` and `mode: 'create'`:
- `isSafeGitRef(stack.baseBranch)`; `hasCommit(repo, stack.baseSha)`.
- Trust: `latestTip(repo, refs/heads/<baseBranch>)` must be `baseSha` or a descendant of it (`merge-base --is-ancestor`).
  Otherwise `WorktreeError("the branch of GWP-A is not at a commit this runner recorded ...")`: the shift is rejected
  with `worktree_failed` (back-off), nothing is created. B never starts on a commit the runner did not record for A.
- Start point is `baseSha` (no fetch of the working branch, no `onFetched`, no syncMain); `addWorktreeOnBranch(repo,
  branch, path, baseSha)`; `recordTip(... 'created')`; ledger as today. Never writes A's branch.
- Branch already there (a retried first shift): reused as today, then the containment check below.
- Every shift of a stacked card (`reuse` or `create`): after `ensureWorktree`, `merge-base --is-ancestor baseSha HEAD`
  (or origin's working tip when `landed`) must hold, else reject `worktree_failed` ("the card branch does not contain
  its base GWP-A <sha>"). The result is reported as `shift.started.worktree.stackedOn`.
- `supervisor.ts`: skip `prepare.rebase` and syncMain for a stacked spec (the server sends false anyway; belt and
  braces). `startBaseSha` = `stack.baseSha` for a stacked card (guard `baseSha`, `baseFromOrigin: false`, the agent's
  base note).

### 5.6 Runner: review diff, stats and handoff (`git/review-refs.ts`, `shifts/supervisor.ts`)

- New `stackReviewRefs(mr, worktree, stack, auth)`: `{ baseBranch: stack.baseBranch, baseSha: stack.baseSha,
  label: '<GWP-A> <branch>', baseFrom: 'recorded', main }` (main from origin as today, base ingested by sha). The
  handoff (`supervisor.ts` ~8259, and the changed-paths reads at ~6876/~6970 for the check scope) uses it when the
  brief has `stack` and not `landed`. `computeDiffStats` and `computeCardDiff` need no change (they take `refs`).
  Result: `baseSha...HEAD` = B's own commits; the stored `card_diffs.base` names GWP-A.
- `dropLocalOnlyAtHandoff` keeps working against the working branch (A's commits are not on the local working branch).
- Handoff containment: a stacked handoff is refused unless HEAD contains `stack.baseSha` (or, `landed`, origin's
  working tip): "merge GWP-A's commit <sha> into this branch first". The report carries `stackBaseSha` (or
  `unstackedTo`), which the server records with `ReviewRequested` (clears `stack_conflict_onto`; `unstackedTo` clears the stack).

### 5.7 Runner: `card.restack` command (`git/restack.ts`, new; command handler next to `finalize.execute`)

Payload: `{ cardId, ref, repoId, remoteUrlNormalized, worktreePath, branchName, workingBranch, from: Sha,
onto: { kind: 'card', ref, branch, sha } | { kind: 'working' }, commitAs/postAs fields as finalize, signOff }`.
Steps, under `withWorktreeHeld(worktree, 'restack')` and the card barrier (a running shift of B: return `busy`):
1. `ensureWorktree` reuse; clean tree required (else error); `from` must be an ancestor of HEAD (else error).
2. Target: `onto.sha` with the trust rule of 5.5, or origin's Rule B tip of the working branch.
3. HEAD already contains the target -> `up_to_date` (no move).
4. No merge commits in `from..HEAD` -> `rebase --onto <target> <from>` (only B's own commits are replayed; A's old
   commits are dropped, also when A was rewritten by its own rebase or landing).
5. Merge commits in `from..HEAD` (an earlier conflict resolution): `onto.sha` -> `merge <target>`; working ->
   `rebase --rebase-merges --onto <target> <from>`.
6. All of it through the existing private-repository machinery: refactor `rebaseInPrivate` so the target can be given
   (a sha plus an upstream) instead of resolved from the base branch name; reuse `moved()` (compare-and-swap,
   `recordTip` when trusted, sign-off), `failRebase`, `recordCardConflict`.
7. Result: `{ ok: true, outcome, headFrom, headTo, onto: <sha used>, treeSame: tree(headFrom) === tree(headTo) }`,
   `{ ok: false, conflict: true, conflictedFiles }`, `{ ok: false, busy: true }` or `{ ok: false, error, rebaseError? }`.
Never touches A's branch; every ref write goes through the runner's git (journaled), so other shifts' guards excuse it.

### 5.8 Server: restack pass and result (`dispatcher/stack.ts`, `commands/stack.ts`)

`stackPass(ctx)` in the dispatcher tick (after `phasePass`, before `orderGatePass`), idempotent, one transaction per card:
- Select stacked cards with `claim_id IS NULL`, no pending restack, `retry_after` passed, status not cancelled/done,
  whose target exists and differs from `stack_base_sha` (A head moved, or A landed), and no `stack_conflict_onto`
  equal to the target. Any stage, also a stacked card that reached the Finalize stage and is held there (5.3 clause 2).
- Append `CardRestackRequested` and enqueue `card.restack` to `home_workstation_id` (capability `stack:1`).
- A pending restack older than 30 min with no result is cleared and requested again (runner offline: harmless repeat).

`applyRestackResult` (command.result of `card.restack`):
- Stale result (the card's `stack_base_sha` or the target changed meanwhile): clear pending only; the pass asks again.
- `ok`: `CardRestacked` (with `requestedAt` = the pending request's time). If `treeSame` and the head moved: also
  `CardHeadObserved { source: 'rebase' }` with review, test and owner approval kept (`paths: []`), so the verdicts are
  re-pinned and B goes on. If the tree changed and B is past Build: `recheck: true` -> B back to Build with a note:
  "GWP-A changed (<from> -> <to>) / GWP-A landed: GWP-B was updated onto it and goes back to Build to run its checks,
  then review and test again." At Build: just recorded.
- `conflict`: `RebaseConflict` (stage = B's stage, `baseBranch` = 'GWP-A <branch>' or the working branch, `stack`
  set) + `cardConflictAttemptEvents`; `cardConflictBrief` gets a stack variant: step 2 merges `<target sha>` (GWP-A's
  commit, which is not on origin) or `origin/<working>` into the scratch branch. B waits in Build; nothing lands; the
  card keeps all its commits.
- `busy`: clear pending (next pass retries). `error`: `CardRestackFailed` + back-off; after 3 in a row a desk item
  (reuse `raiseRejectionStormItem`'s pattern).

Interaction with GWP-611's re-check (`orderRecheckDueSql`, `orderGatePass`): after A lands, A's `landed_at` is later
than B's last verification, so GWP-611 would send B back to Build a second time even after a tree-same restack.
- `lastVerifiedSql` (dependencies.ts) becomes `GREATEST(<today's value>, COALESCE(c.stack_verified_at, '-infinity'))`.
  `stack_verified_at` is the time the tree-same restack onto the working branch was requested; the runner fetched
  origin's working tip after that, so every dependency whose `landed_at` is not later is in that tip, and an
  identical tree proves the verified content is what lands. Anything that landed later still triggers the re-check.
- A changed tree sends B to Build (`recheck`); its build handoff is a verification under today's `lastVerifiedSql`,
  so no second re-check follows.
- `orderGatePass` skips stacked cards (`c.stack_base_card_id IS NULL`): a stacked card is moved by `stackPass` only.

Chains: C is stacked on B. When B is restacked its head moves; B goes back to Build (or keeps its verdicts); C becomes
stale as soon as B's head moved and is restacked once B has passed review again (or at once when B's verdicts were
kept). When A lands, B is restacked onto the working branch (unstacked); C's base B is not landed, so C follows B's new
head; when B lands, C is restacked onto the working branch. Every change upstream reaches every card downstream
through the same rule, one link at a time.

### 5.9 Landing order and safety

- Server: the stacked refusal joins GWP-611's gate. `OrderGate` gains `stackedOn: { ref, sha } | null` (from
  `stack_base_card_id`), and `orderGateRefusal()` returns `{ code: 'stacked_unlanded', message: 'GWP-B is built on
  GWP-A's branch: it is rebased onto the working branch and checked again after GWP-A lands, and only then merged' }`
  before its other checks. Because GWP-611 calls `orderGateRefusal` on every landing path (`queueExecute`,
  `requestFinalize`, `resolveLargeMergeIn`, `resolveRequirementGapIn` with `orderHeldEvents`), one check covers the
  BA's finalize, the manager's Finalize button and the desk approvals. No separate check in `queueExecute`. This is
  needed beyond GWP-611's own rules: a cancelled A counts as landed and brings no code, so without it B could land
  with A's commits. The dispatcher never offers Finalize to a stacked card (5.3), and the needs-code dependency
  itself still requires landing at Finalize.
- Runner (defence in depth): `FinalizeExecutePayload.stack?: { baseCardRef, baseSha }`; `executeCompletion` refuses
  before anything else when it is present.
- So B lands only after A landed and B was restacked onto the working branch, and only with verdicts bound to that
  head: B's commits that land were reviewed and tested on a base containing the final A (or on an identical tree).
- A cancelled while B is stacked: `landedSql` counts it as landed, but the target is "none": B is held (not
  dispatched, not restacked onto the working branch, which would silently drop A's code). `stackState = base_cancelled`.
  The decision is Ada's (GWP-613). This card provides the primitive `resolveStackEvents(card, 'drop' | 'adopt')`:
  `drop` requests `card.restack` onto the working branch (A's commits removed; B to Build), `adopt` clears the stack so
  A's commits become B's own (diff base back to the working branch; B to Build). Unit-tested here, wired by GWP-613.
- A dependency removed or its kind changed after stacking: the stack is a fact of B's branch, not of the dependency;
  B stays stacked and follows A until A lands, or Ada resolves it as above.
- Shift budget: each recheck round uses shifts of B (build, review, test). The build pass is free; review and test
  rounds count as today. Many upstream reworks can reach B's stop-loss; that is the intended brake.

### 5.10 Shift guard

No rule is relaxed. A's commits in B's branch are below B's `startSha`, so no rule judges them as the shift's own
work; A's branch is never moved by B's shift; the runner's own moves (restack, A's landing) are journaled and
excused. Changes: the guard's `baseSha` is A's commit for a stacked card (`cardHasOwnWork` counts B's commits only).
Tests prove the guard still restores A's branch when B's session moves it.

### 5.11 The kind in Ada's order actions, and its undo (owner's note, 2026-12-24)

All server-side; `aom ceo act` passes flags through (`ceoParams`), so the runner does not change. The default of
every new parameter is 'code' (needs the code). The policy class stays `card.order`.
- `depend-add --card X --on A [--on B]... [--kind code|order]` (`ceo/actions13.ts`): the kind applies to every
  `--on`; `execute` passes `kinds` to `changeCardOrderIn`. An `--on` the card already waits for is refused as today
  ("already waits for A; change its kind with depend-change --on A --kind ...").
- `depend-change`: two forms (a zod union):
  - `--card X --from A --to B [--kind code|order]`: as today; the new order on B gets the kind (default 'code').
  - `--card X --on A --kind code|order`: changes the kind of an existing order with `changeOrderKindIn` (GWP-611),
    refused when X does not wait for A or the order already has that kind. No cycle check (the set does not change).
- `depend-remove`: unchanged, but its undo restores the removed order with its kind (below).
- `draft-cards` (`ceo/actions3.ts`): a `dependsOn` item is a position, a ref, or `{ "on": <position|REF>, "kind":
  "code|order" }` (mirrors the BA's split `{ child, kind }`); `batchOrderRefusal` reads `on`; `execute` passes the
  'order' entries as `kinds` to `changeCardOrderIn`. A card named twice keeps 'code' (as `splitDependsOn`). The
  result text says "lands after" for 'order' entries.
- Messages: `orderMessage` and the thread notes use the kind wording GWP-611 already has in `orderNotes`
  ("lands after GWP-A: only the order, it is built now and merges after it").
- Undo (`depend-restore`): the inverse records the kinds. `params: { card, dependencies: before, kinds: beforeKinds }`,
  `preconditions: { dependencies: after, kinds: afterKinds }` (maps of dependency id -> kind, read with
  `currentOrders()` inside the transaction). `restoreCardOrder(ctx, user, cardId, dependencies, kinds?)`:
  `changeCardOrderIn(next = dependencies, kinds)` restores re-added orders with their kind; then, for every order that
  stayed and whose kind differs from `kinds`, `changeOrderKindIn` sets it back. The precondition in `ceo/commands.ts`
  also refuses ("the order of the card was changed again since") when a current kind differs from
  `preconditions.kinds`. An undo record written before this change has no `kinds`: it restores the set as today
  (re-added orders as 'code') and skips the kind comparison.
- `packages/shared/src/prompt/ceo.ts`: the order line documents `--kind` on depend-add and depend-change, the
  `--on ... --kind` form and the `{ "on", "kind" }` item of draft-cards, and that the default is 'needs the code'.

## 6. Files to change

| Area | File | Change |
|---|---|---|
| shared | `packages/shared/src/protocol/runner.ts` | `WorktreeSpec.stack`, `shift.started.worktree.stackedOn`, handoff `stackBaseSha`/`unstackedTo`, `card.restack` payload/result, `FinalizeExecutePayload.stack`, `STACK_CAPABILITY` |
| shared | events schema, card DTO | `CardStacked`, `CardRestackRequested`, `CardRestacked`, `CardRestackFailed`, `RebaseConflict.stack`, `CardStack`, `BUILD_AHEAD_STAGES`, `PASSED_REVIEW_STAGES` |
| shared | `packages/shared/src/prompt/ceo.ts` | the kind on Ada's order actions (5.11) |
| server | `migrations/<next>_card_stack.sql` | columns above |
| server | `dispatcher/stack.ts` (new) | SQL helpers, `stackState`, `stackPass`, `resolveStackEvents` |
| server | `dispatcher/candidates.ts` | dependency clause exception next to `holdsAtStageSql`, freshness clause, `stackHome` eligibility |
| server | `dispatcher/dependencies.ts` | `dependencyHoldsStage` mirror of the exception; `lastVerifiedSql` with `stack_verified_at`; `OrderGate.stackedOn` |
| server | `dispatcher/order-gate.ts` | `orderGatePass` skips stacked cards |
| server | `dispatcher/claim.ts` | stack on first build claim, `rebase:false` over `recheckRebase`, no syncMain |
| server | `dispatcher/dispatcher.ts` | run `stackPass` (before `orderGatePass`); trigger types |
| server | `commands/stack.ts` (new), `runner-gateway/handlers.ts` | `card.restack` result |
| server | `commands/shifts.ts` | `CardStacked` at shift.started; handoff stack fields |
| server | `commands/finalize.ts` | `orderGateRefusal` stacked refusal; `queueExecute` payload `stack` |
| server | `commands/conflict-attempts.ts`, `commands/rebase.ts` | stack variant of the DevOps brief and conflict text |
| server | `commands/stop-loss.ts` | recheck counts as a free build pass |
| server | `projections/cards.ts` | projectors of the new events |
| server | `queries/workability.ts`, `queries/cards.ts`, `commands/card-facts.ts`, `runner-gateway/brief.ts` | stackHome reason, card stack, facts, brief section |
| server | `ceo/actions13.ts`, `ceo/actions3.ts`, `ceo/undo-commands.ts`, `ceo/commands.ts` | kind on depend-add/change and draft-cards; undo restores kinds (5.11) |
| runner | `git/worktrees.ts` | create from base sha, trust and containment checks |
| runner | `git/rebase.ts` | factor the target out of `rebaseInPrivate` |
| runner | `git/restack.ts` (new) + command handler | `card.restack` |
| runner | `git/review-refs.ts` | `stackReviewRefs` |
| runner | `git/completion.ts` | refuse a stacked payload |
| runner | `shifts/supervisor.ts` | stacked spec: no rebase/sync, containment, base sha, handoff refs and refusal, capability |

Estimated 1,300 to 1,900 changed lines with tests. Large; one card, built in this order, each slice with its tests:
(1) shared + migration + projections; (2) runner create, containment, diff base, completion refusal; (3) server gate,
claim, brief, order-gate refusal; (4) runner `card.restack`; (5) server pass + result + conflict path + re-check
interaction; (6) chain and multi-dependency tests; (7) the kind in Ada's order actions and their undo (independent of
1 to 6; can go first). A split would leave stacked cards that cannot follow their base, so it is not recommended.

## 7. Acceptance criteria -> design -> tests

| AC | Design | Unit tests (builder) |
|---|---|---|
| 1. A <- B <- C: B and C built while A is in test, land A, B, C | 5.3 gate (B after A passed review, C after B passed review), 5.8 chain, 5.9 order | server: candidates for A in test -> B build eligible; C eligible only after B passed review; finalize not offered to stacked B; scenario test over projections A->B->C landing order. E2E chain on a test repository: tester |
| 2. B not dispatched before A passed review; base = A's reviewed commit, recorded | 5.1 passed review, 5.3, 5.4, 5.5, `CardStacked` | server: A in build/review/large first approval -> not eligible; A in test with `reviewed_sha = head_sha` -> eligible on A's home only; claim payload stack sha = A.head_sha; `CardStacked` sets columns. runner: worktree created at base sha; refused when A's recorded tip does not contain it |
| 3. A gets a commit -> B updated, review and handoff checks again; never a base older than A's head at merge | 5.3 freshness, 5.7, 5.8 recheck to Build, 5.9 | server: A head moves -> B not dispatchable, pass requests restack; result tree changed -> B to Build, free pass; tree same -> verdicts kept; stale result ignored. runner: restack after A fast-forward and after A rewritten |
| 4. A lands -> B rebased onto the working branch, checks again before merge; never before A | 5.7 onto working, 5.8 (with GWP-611's re-check), 5.9 | runner: restack onto working drops A's old commits (A landed rewritten via finalize rebase), with merges uses rebase-merges; completion refuses `stack`. server: `orderGateRefusal` refuses a stacked card (also with A cancelled) on every landing path; A landed -> restack onto working -> unstacked; tree same -> `stack_verified_at` set and `orderRecheckDueSql` false for A; tree changed -> Build, and after the build handoff no `DependencyRecheckDue`; `orderGatePass` ignores a stacked card at Finalize |
| 5. Review/diff only B's changes; guard does not flag A's commits | 5.6, 5.10 | runner: card diff and stats of stacked B list only B's paths; guard: B's shift with A's commits below start -> no violation; runner-journaled move of A -> no violation; B's session moving A's branch -> still restored |
| 6. Conflict reported on B, B waits, existing conflict path | 5.7 conflict, 5.8 conflict | runner: restack conflict -> `RebaseConflictError` with files, card branch unchanged. server: conflict result -> `RebaseConflict` with stack, B in Build, DevOps brief merges the target sha; conflict build dispatchable with `rebase:false`; handoff containment records the new base |
| 7. More than one open needs-code dependency follows the rule | rule 2 (5.3 `stackTopSql`) | server: C needs A and B, B stacked on A -> C stacked on B; C needs A and D unrelated -> waits; C needs A and B, B not yet stacked -> waits; C needs A ('code') and D ('order', workflow builds ahead) -> stacked on A, D still holds Finalize; C needs A and D ('order' acting as 'code') -> waits |
| Owner's note: kind in Ada's actions, undo restores it | 5.11 | server (`ceo-card-order.test.ts`): depend-add with `--kind order` writes 'order', without it 'code'; depend-change `--from/--to --kind`; depend-change `--on --kind` changes the kind, refused when equal or absent; draft-cards `{ on, kind }`; undo of depend-remove of an 'order' order restores 'order'; undo of a kind change restores the old kind; undo refused when the kind changed since; an old undo record without kinds still restores the set |

Also regression: the existing rebase, completion, worktree, shift-guard, candidates, `dependency-kind.test.ts` and
`ceo-card-order.test.ts` tests stay green; a card with no stack and default kind behaves exactly as today.

Left for the testers (integration/e2e): the A <- B <- C chain on a test repository (B and C built while A is in test;
a rework commit on A reaches B and C and they are re-checked; landing order A, B, C; each landed commit's checks ran on
a base containing the final A). GWP-611's `e2e/tests/dependency-kind.spec.ts` is not expected to change.

## 8. Risks

- Correctness of the gate is the safety of the feature: the freshness clause must be in `CANDIDATES_SQL` (and so in
  `isCandidate`), and `orderGateRefusal` must refuse; both are tested with a stale B at every stage.
- Two passes move cards around a landing: `stackPass` (stacked cards) and GWP-611's `orderGatePass` (everything
  else). Keeping them disjoint (`orderGatePass` skips stacked cards) and running `stackPass` first avoids a double
  trip to Build; `stack_verified_at` is the only bridge between them and is conservative (request time).
- Home workstation: a chain is confined to A's workstation; if it has no free builder, B waits (the board says so).
- Rewritten A (A's review-start rebase or landing rebase) is handled by `rebase --onto <target> <recorded base>`; with
  merge commits in B the fallback keeps old A commits in B's history while A is unlanded (no content of their own).
- Cost: each upstream change costs downstream cards a build, review and test round unless the tree is identical.
- Older runners: no `stack:1` capability -> never offered a stacked build; behaviour as today.
- GWP-613 shares `workability.ts`/`cards.ts`: this card adds only the `stackHome` placement reason and `CardStack`;
  the dependency wait wording is GWP-613's.

## 9. Assumption review against the landed GWP-611 (revision 2)

1. Did not hold. The column is `card_dependencies.kind`, values `'code'` / `'order'`, NOT NULL DEFAULT `'code'`
   (not `needs_code` / `only_order` with NULL), and GWP-611 adds "acts as": an 'order' dependency acts as 'code' on a
   workflow that cannot build ahead. Change: `needsCodeSql` is `d.kind = 'code'`; `stackTopSql` ignores open
   dependencies that do not hold the card at its stage (`holdsAtStageSql`), so an 'order' dependency never blocks
   stacking where it builds ahead and still blocks it where it acts as 'code' (5.1, 5.3, AC 7 tests).
2. Held. The gate is still one `NOT EXISTS` clause in `CANDIDATES_SQL`, with GWP-611's `holdsAtStageSql` inside it;
   the build-ahead exception goes next to it (`stackExemptSql`), and its TS mirror next to `dependencyHoldsStage`.
3. Held. 'Needs the code' stays wait-until-landed at every gated stage; GWP-611 adds no branch, base or waiting-since
   field for the dependent card (`cards.landed_at` is a stamp on the dependency). `stacked_at` stays.
4. Did not hold. GWP-611's wait before the merge is not only a dispatch gate: `orderGate`/`orderGateRefusal` refuse
   every landing path, and `orderGatePass` with `orderRecheckDueSql` sends a card verified before a dependency landed
   back to Build, for any kind. Changes: the stacked refusal moves into `orderGateRefusal` (one check, all landing
   paths; no separate `queueExecute` check); `lastVerifiedSql` counts a tree-same restack onto the working branch
   (`stack_verified_at`) so B is not sent back twice; `orderGatePass` skips stacked cards; a stacked claim forces
   `rebase: false` over GWP-611's `recheckRebase` (5.2, 5.4, 5.8, 5.9).
5. Held. `DependencyState` has `kind` and `actsAs`; `stackState` reads them.

Owner's note (not an assumption): the kind in Ada's `depend-add`, `depend-change`, `draft-cards`, and an undo that
restores it, is added as 5.11 and build slice 7.
