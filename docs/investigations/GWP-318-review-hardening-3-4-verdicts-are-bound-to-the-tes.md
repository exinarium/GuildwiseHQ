# Verdicts are bound to the tested commit (review hardening 3/4)

## Question

A review approval or a test pass is given for one commit. If the card branch later moves from that commit (A) to
another one (B), the verdict for A must stop counting: the card goes back to review or test for B before it can
advance, merge or be finalized, and the card thread says why. The card asks us to:

- confirm this for every verdict (reviewer approval, second reviewer, PR review rounds, tester pass, test deploy)
  and every gate (stage advance, approval desk, owner approval, finalize/merge);
- check every kind of head move (builder push, rework, base merge, force-push or rewrite);
- confirm that the GWP-79 owner approval exception is narrow, or narrow it;
- check the runner's review checkout (`ReviewHeadMovedError`) and which commit a posted verdict names;
- close the gaps we find and add tests that fail when the commit comparison is removed.

This report covers the lean team workflow (`code` v6 and later), the only one where the server tracks the card's
head commit. Classic workflows (v5 and earlier) are covered under "Gaps not fixed here".

## Findings

### How the head is tracked today

- `cards.head_sha` changes only through `ReviewRequested` (the build handoff, bound to the commit the runner measured),
  `CardHeadObserved` (emitted by `leanHeadEvents`, `apps/server/src/commands/shifts.ts` ~1282, when a card shift
  starts at a commit other than `head_sha`), `EvidenceLapsed` and `OwnerApprovalLapsed`.
- So any change a shift makes becomes visible when the next shift starts, as one `CardHeadObserved` with a
  `source` label: `rebase` (the runner rebased before the shift), `conflict` (stage `merge_review`), `docs` (stage
  `docs`), `shift_start` (build/investigate), and `bugfix` (any other stage).
- The finalize execute sends `expectedSha = head_sha` (`queueExecute`, `finalize.ts` ~266). The runner lands only that
  commit and otherwise answers `headMoved` (`applyFinalizeResult` ~1032).
- Runner-side moves (DCO sign-off rewrites, DevOps conflict fast-forwards, `branch-moves.ts`) are also observed at
  the next shift start, or caught by `expectedSha` at execute. A sign-off rewrite changes no file, so a tree diff of
  the two commits is empty (see ledger GWP-45/60/61/64/66).

### Verdict by verdict

| Verdict | Commit stored? | Checked against the head? |
| --- | --- | --- |
| Build evidence (builder handoff) | Yes: `build_evidence.sha` = runner-measured `msg.headSha` | Yes, by review shifts (below). Re-pinned to the new head on `rebase`, `conflict` **and `docs`** sources **by label**, whatever changed. |
| Reviewer approval (pre_review, review, merge_review, second reviewer) | **No.** `ReviewApproved` has no sha. Indirectly bound: `reviewShaProblem` (shifts.ts ~1073) refuses a verdict unless `build_evidence.sha == head_sha == shift.start_sha`. A review shift that starts at a new head (not a rebase) gets `EvidenceLapsed` and goes back to Build (~1354). | **Only at review time.** No later gate compares the reviewed commit with the head. After the review, `head_sha` follows every observed move, and finalize lands whatever `head_sha` is. |
| Review approvals count (`review_approvals`, two needed on high risk) | No sha | Reset to 0 on any return to Build; **carried over a runner rebase** between the first and the second approval (by design: `rebaseBefore: true` on review stages). |
| Owner approval (`owner_approval` human step) | Yes: `ApprovalRequested.sha`, `owner_approved_sha` | Yes: `decide()` refuses on a sha mismatch (approval.ts ~385, re-asks); `viewedSha` check; `ownerApprovalLapse` at `requestFinalize`, `baFinalizeEvents`, `resolveRequirementGapIn`. The carry follows the changed paths (GWP-79, implemented: `owner-approval-carry.ts`, runner `approval-diff.ts` with `--no-renames`). |
| Test deploy (`test_deploy` server stage) | Yes: `sha: head_sha` on its event | Yes: restarts the environment when it runs another commit than `head_sha` (test-environments.ts ~527). |
| Tester pass (`TestPassed`) | **No.** Payload has `evidence` and `toStage` only. The runner sends `headSha` on a tester handoff only when the handoff checks are configured. | **Never.** Docs and finalize do not compare it with anything. |
| Desk large-merge approval | Not sha-bound, but only for non-lean workflows (no `head_sha`) | `expectedSha` not sent when there is no `head_sha`. |
| PR review rounds (external pull requests) | Yes: `pr_review_runs.head_sha` = the checked-out `spec.headSha` | `createReviewCheckout` throws `ReviewHeadMovedError` when the fetched PR head ≠ `spec.headSha`; the run ends `head_moved` (tested in `reviewer-sandbox.test.ts` with real git and `pr-review-run.test.ts`). A round whose runs saw different heads ends `heads_differ`. The post names `commit_id = spec.headSha`, and the event is **hard-coded `COMMENT`**: a PR review can never approve. No approval exists to lapse. |

### Gates

| Gate | Compares a stored commit with the head today? |
| --- | --- |
| Review verdict accepted (`applyShiftReport`) | Yes (`reviewShaProblem`), but against `shift.start_sha`. The reviewer's head at report time is not reported (the runner attaches `headSha` only to build handoffs and check-carrying handoffs). |
| Owner approval decide | Yes (`ap.sha`, `viewedSha`) |
| Test → Docs, Docs → Finalize (stage advance) | **No** |
| Finalize (`requestFinalize`, `baFinalizeEvents`, `resolveRequirementGapIn`) | Owner approval only (`ownerApprovalLapse`), and only when the owner approval is required. **No review or test check.** A card without required owner approval (the common small card) has no server-side check at all after review. |
| Runner finalize execute | `expectedSha = head_sha`, so it lands the last observed head, not the reviewed one. |
| `headMoved` at execute | Owner-approval cards go back to **owner approval** for a commit nobody reviewed and with no build evidence; other cards go to Build. |

### Gaps found

- **G1, review verdict not bound after review.** A head move after the review approval (tester, writer, BA shift,
  post-review base merge) only updates `head_sha`. Finalize lands it. For cards without required owner approval
  nothing compares it with the reviewed commit. Today only the runner's post-shift guard keeps a tester to E2E
  paths and a writer to docs (GWP-317's area). The server has no second line.
- **G2, test pass not bound at all.** `TestPassed` stores no commit and no gate compares one.
- **G3, the `docs` source re-pins `build_evidence` by label**, so a docs-stage code change looks like evidenced code.
  This is the label trust the planner flagged. The owner approval no longer trusts the label (GWP-79), but the
  build evidence still does.
- **G4, GWP-79 classifier: `docs/**` is non-code for every file under `docs/`.** `docs/evil.ts`, `docs/conf.py` or
  `docs/build.js` would keep the owner approval. That is exactly the "code file under a docs path" the card
  forbids. Renames are handled: `--no-renames` lists both sides, so `src/a.ts → docs/a.md` shows `src/a.ts` as
  code. Everything else in the classifier is narrow enough: always-code wins first, unknown is code, diff errors and
  truncation fail closed, and the diff must be exactly approved→head.
- **G5, a review verdict for a head that moved during the review is only caught through `shift.start_sha`.** The
  runner does not report the head at verdict time, so a reviewer commit that got past the guard would not be seen
  by the server.
- **G6, `headMoved` at execute sends an owner-approval card back to owner approval, not Build.** The new commit has
  no build evidence and no review.
- **G7, nothing shows the verdict commits on the card.** The lean DTO exposes `headSha`, `evidence.sha` and
  `ownerApproval.approvedSha`. There is no reviewed or tested commit, and the web card page shows none of them.

GWP-79 exception, verdict: it applies **only** to the owner approval (`CardHeadObserved.ownerApproval`,
`owner_approved_sha` re-pin), as designed. It cannot carry a review or test verdict, because neither is bound today
(G1/G2). It is too broad in one place (G4), which this card narrows.

## Options compared

**Where to decide a lapse**

| Option | Pros | Cons |
| --- | --- | --- |
| A. Only at the finalize gates (like the owner approval) | Small | Docs and BA shifts work on a card whose verdicts already lapsed, and the card stalls until finalize. Stage advances stay unchecked. |
| **B. At shift start (where the move is observed, with the runner's path diff) plus a pure sha comparison at every gate (chosen)** | The card goes back as soon as the move is seen, with the reason in the thread. The gates are a plain `bound_sha === head_sha` comparison: easy to test and to mutate for the proof. | Needs runner diffs for two more commits (one `git diff --name-only` each, local). |

**What a verdict carries over**

| Option | Verdict |
| --- | --- |
| Any move lapses review and test verdicts | Unworkable. Docs writers always commit after the test pass, and testers commit E2E spec edits after the review (by design, GWP-71/79). Every card would loop. |
| **Path-based, per verdict (chosen)** | Review verdict: carries over a move whose diff from the reviewed commit has **no code path** (the same narrowed classifier as the owner approval: tests, docs, changelog, what's-new). Test verdict: carries over a move whose diff from the tested commit has **only docs, changelog or what's-new**. A changed test or code file lapses it. Unknown diff: lapse (fail closed). |

**Where a lapsed verdict sends the card**

- Review lapsed (code changed): **Build**, through the existing `EvidenceLapsed`. `reviewShaProblem` needs build
  evidence for the new commit, and the existing review-stage lapse and execute `headMoved` already do this.
- Test lapsed (tests changed, code did not): **`test_deploy`** when the workflow has it (the environment restarts at
  the new head), else `test`.

## Recommendation and design

### Data model (migration `apps/server/migrations/3054_verdict_binding.sql`; use the next free number)

```sql
ALTER TABLE cards ADD COLUMN IF NOT EXISTS reviewed_sha text;
ALTER TABLE cards ADD COLUMN IF NOT EXISTS tested_sha text;
```

Both are projected from events, so a projection rebuild rebuilds them (check that the rebuild list or reset in
`projections` includes the new columns the way it does `owner_approved_sha`).

### Events (`packages/shared/src/events/card.ts`, `code-v6.ts`). Additive, all new fields optional

- `ReviewApproved.sha?: string`: the commit the reviewer read (`shift.start_sha ?? card.head_sha`). It is set on every
  approval, so the second reviewer's approval carries its own commit too.
- `TestPassed.sha?: string`: the tester's commit at the pass (`msg.headSha ?? shift.start_sha ?? card.head_sha`).
- `CardHeadObserved.review?` and `CardHeadObserved.test?`: the same shape as the existing `ownerApproval`
  (`{ kept, from, paths?, pathCount?, codePaths?, reason? }`), recorded with the decision.
- New `TestPassLapsed { cardId, testedSha, actualSha, fromStage, toStage, paths?: string[] (≤50), reason?: string }`.
- `EvidenceLapsed`: add an optional `verdict: 'review'` and `codePaths?`/`reason?` so the thread text and the card
  history name the cause. The existing projection is unchanged.

### Projections

- `ReviewApproved` (`projections/cards.ts`): `reviewed_sha = COALESCE(p.sha, head_sha)`. The fallback covers events
  from before this change, which is replay-safe: at that event position `head_sha` was the reviewed commit, since
  `reviewShaProblem` required it.
- `TestPassed`: `tested_sha = COALESCE(p.sha, head_sha)`.
- `ReviewRequested` (each build handoff starts a new round): `reviewed_sha = NULL, tested_sha = NULL`.
- `CardHeadObserved` (`projections/code-v6.ts` ~95): re-pin `reviewed_sha` to `p.sha` when `p.review?.kept` and
  `reviewed_sha = p.review.from`; the same for `tested_sha` with `p.test`. **G3:** the `build_evidence` re-pin follows
  `p.review.kept` when `p.review` is present. Older events (no `review`) keep the label rule.
- `TestPassLapsed`: `stage = toStage, status = 'queued'`, `tested_sha = NULL`, clear the claim fields the way
  `EvidenceLapsed` does, `test_deploy_state = NULL`.

### Protocol (`packages/shared/src/protocol/runner.ts`)

- `prepare.verdictDiffFrom?: string[]` (max 3, sha regex): the commits the server wants diffs from. Send
  `reviewed_sha` and `tested_sha` when set and different from each other; the owner approval keeps its own
  `approvalDiffFrom`.
- `shift.started.verdictDiffs?: ApprovalDiffWire[]` (max 3), each `{ from, to, paths, truncated?, error? }`.
- Runner (`apps/runner/src/shifts/supervisor.ts` ~2155): after `s.startSha`, for each `verdictDiffFrom` ≠ `startSha`
  call the existing `approvalDiff(cwd, from, startSha)`. It is two-dot, `--no-renames`, `-z`, never throws, and
  works for rewritten or force-pushed histories: an unrelated history still diffs as trees, and a missing commit
  gives `error`, so the server fails closed. Persist on the active shift like `approvalDiff`, so a resumed shift
  re-sends it.
- Server (`runner-gateway/brief.ts` ~920): add `verdictDiffFrom` next to `approvalDiffFrom`.

### Shared classifier (`packages/shared/src/workflows/non-code-paths.ts`), G4

- `DOC_GLOBS` becomes document files only: `'**/*.md'`, `'**/*.mdx'`, and under `docs/`: `*.txt`, `*.rst`, `*.adoc`,
  `*.png`, `*.jpg`, `*.jpeg`, `*.gif`, `*.webp`, `*.svg` (write each as `'docs/**/*.<ext>'`, since `globToRegExp` has no
  braces). Any other file under `docs/` is code.
- Add `isDocsOnlyKind(kind)` (`docs | changelog | whats_new`) for the test-verdict rule:
  `classifyForTest(paths, e2eGlobs) → { blocking: string[]; docs: string[] }`, where `blocking` = code + e2e + unit_test.
- Owner-visible: a commit that adds a non-document file under `docs/` now lapses the owner approval. Say so in the
  hand-off and in the changelog.

### Server decision module (new `apps/server/src/commands/verdict-binding.ts`)

```ts
export type VerdictCarry = ApprovalCarry; // { kept, from, paths | codePaths, reason? }

/** Review verdict: kept only when no code path changed since `reviewedSha` (fail closed on any unknown). */
export function reviewCarry(i: { reviewedSha: string; headSha: string; diff?: ApprovalDiffWire; e2eGlobs: readonly string[] }): VerdictCarry;
/** Test verdict: kept only when docs/changelog/what's-new alone changed since `testedSha`. */
export function testCarry(i: { testedSha: string; headSha: string; diff?: ApprovalDiffWire; e2eGlobs: readonly string[] }): VerdictCarry;

/** The gate: pure commit comparison (the mutation target). Null when the verdicts hold for the head. */
export function verdictLapse(card: Row): { verdict: 'review' | 'test'; boundSha: string; actualSha: string } | null {
  const head = card.head_sha as string | null;
  if (!head) return null;                                         // classic workflows: not tracked
  if (card.reviewed_sha && card.reviewed_sha !== head) return { verdict: 'review', boundSha: card.reviewed_sha, actualSha: head };
  if (card.tested_sha && card.tested_sha !== head)   return { verdict: 'test',   boundSha: card.tested_sha,   actualSha: head };
  return null;
}
export async function verdictLapsedEvents(tx: Tx, card: Row, lapse, cause?): Promise<AppendInput[]>; // EvidenceLapsed (review) or TestPassLapsed (test) + thread message
```

`reviewCarry` and `testCarry` share a helper with `approvalCarry` (`owner-approval-carry.ts`): the same fail-closed
checks (no diff, `error`, `from/to` mismatch, `truncated`), with a different classifier predicate. Refactor
`approvalCarry` onto the helper without changing its behaviour.

### Wiring

1. **`leanHeadEvents`** (shifts.ts ~1282), when the head moved:
   - Compute `review = reviewCarry(...)` when `reviewed_sha` is set and ≠ the new head, and `test = testCarry(...)`
     when `tested_sha` is set and ≠ the new head. Read the diff matching each `from` out of `verdictDiffs`.
   - Leave the review stages (`pre_review`, `review`, `merge_review`) as they are: the existing evidence check and the
     `conflict` route already re-review. Record `review`/`test` on the event anyway.
   - In a **post-review stage** (`test`, `docs`, `finalize`, plus any stage whose workflow position is after
     `review`; a fixed set of the built-in ids is enough for v6–v8, document it), when `review.kept === false`:
     `EvidenceLapsed { verdict: 'review', codePaths, reason }` + thread message + `releaseClaimEvents(...,
     'runner_rejected', ..., 'rejected')`, exactly like the review-stage branch. The `CardHeadObserved` is still
     appended first, so `head_sha` and the cause are recorded.
   - Else, in `docs`/`finalize` when `test.kept === false`: `TestPassLapsed` (toStage `test_deploy` if the workflow
     has it, else `test`) + thread message + release.
   - Else: `observed(source)` with `review`/`test` on the payload. A kept verdict posts one thread line like the owner
     approval's "kept" line: "Review and test verdicts kept: only docs changed since abc12345: docs/x.md".
   - Base merges and rebases are not special-cased after the review. A post-review rebase or `syncMain` brings in
     base code, so the review lapses and the card goes to Build. Before the review (`rebaseBefore` on review stages)
     nothing changes.
2. **Finalize gates.** Call `verdictLapse(card)` **before** `ownerApprovalLapse` in `requestFinalize` (~596),
   `baFinalizeEvents` (`ba-finalize.ts` ~125) and `resolveRequirementGapIn` (~801). On a lapse, append
   `verdictLapsedEvents` and return like the owner lapse does (BA message: "The code or tests changed after the
   review/test; nothing was merged: the card went back to <stage>. Finish now.").
3. **Stage advance gates.** In `applyShiftReport`, for success outcomes at `docs` (`StageCompleted`) and `finalize`,
   refuse when `verdictLapse(card)` is set ("the review/test verdict is for X but the branch is at Y"). In practice the
   shift-start check already moved the card, so this is defence in depth. Also refuse a `TestPassed` whose
   `reviewed_sha` is set and ≠ the shift's start head.
4. **Owner approval decide** (`approval.ts` ~385): when `kind === 'approved'` and `card.reviewed_sha` is set and ≠
   `card.head_sha`, append `verdictLapsedEvents` (Build) and return `'stale'`. Do not touch `sendBackStep`
   (GWP-316 edits it).
5. **`applyFinalizeResult` `headMoved`** (finalize.ts ~1032), G6: always `EvidenceLapsed` (Build) with the existing
   text, also for owner-approval cards. The server never observed that commit and cannot classify it. Owner-visible
   change: say so in the hand-off.
6. **Review verdict at report time**, G5:
   - Runner (`supervisor.ts`, report attach ~6490): for every outcome report of a card shift with a worktree, set
     `attach.headSha ??= rev-parse HEAD` (cheap, measured by the runner).
   - Server (`applyShiftReport` ~357): for a success outcome in a review stage, refuse when `msg.headSha` is present
     and ≠ `shift.start_sha ?? card.head_sha`: "the card branch moved during the review (you read A, it is at B): no
     verdict is recorded; finish the shift, the card is reviewed again". An older runner without `headSha` keeps
     today's behaviour.
   - Record `sha` on `ReviewApproved`/`TestPassed` as above.
7. **The card shows it** (G7): `LeanCardDtoSchema` (`packages/shared/src/api/cards.ts`) gains
   `reviewedSha: string | null`, `testedSha: string | null`. `leanCardDto` (`commands/review-risk.ts`) fills them. On
   `apps/web/src/pages/CardDetail.tsx` (with the existing `Meta` rows) show "Reviewed at", "Tested at", "Owner approved
   at" (10-char sha, mono) and a "(earlier commit)" hint when one differs from `headSha`. The thread lines carry the
   reasons.

### PR review rounds (requirement 5)

No change. The checkout refuses a moved head (`ReviewHeadMovedError` → `head_moved`, nothing posted), the round
refuses runs with different heads, and the post is `COMMENT` with `commit_id` = the checked-out commit, so no approval
can exist for B. Add one runner test that pins this (below).

## Acceptance criteria → design

| Criterion | Where |
| --- | --- |
| Every approval and test pass stores its commit, and the card shows it | `ReviewApproved.sha`, `TestPassed.sha` → `reviewed_sha`/`tested_sha`; `owner_approved_sha` exists; DTO + CardDetail rows |
| After A→B, an approval or pass for A does not let the card advance, merge or finalize; it goes back and the thread says why | `leanHeadEvents` lapse at shift start; `verdictLapse` at finalize ×3, stage advance, owner decide; `headMoved` → Build; thread messages in `verdictLapsedEvents` |
| Holds for builder pushes, rework commits, base merges, force-pushes | All are observed at shift start as a diff from the bound commit (two-dot tree diff, rewrite-safe); rework passes through `ReviewRequested` (clears both); unobserved moves are caught by `expectedSha` → `headMoved` → Build |
| GWP-79 exception confirmed narrow or narrowed | Narrowed: `DOC_GLOBS` documents only (G4). Tests show that a docs-, test- or changelog-only move keeps the owner approval and that a code file under `docs/` or a renamed code file lapses it |
| A review started on A that finds B when it posts records no approval for B | Server refusal on `msg.headSha ≠ start_sha` (+ runner always attaches `headSha`); existing `reviewShaProblem`; PR reviews: `ReviewHeadMovedError`, COMMENT-only |
| Tests pass on hardened code and fail with the comparison removed; both runs in the hand-off | Mutation targets: the `!==` in `verdictLapse`, the `kept` decision in `reviewCarry`/`testCarry`, the `msg.headSha` check |
| Gaps not fixed here filed | Classic workflows: backlog suggestion, high priority (see below) |

## Tests (builder)

Server, new `apps/server/test/verdict-binding.test.ts`, using `helpers/lean.ts` (`leanPipeline`, `runAt(name, ev,
attach, sha, { approvalDiff, verdictDiffs })`) as in `code-v6.test.ts` "owner approval follows the changed paths":

1. Review approved at SHA1, test passed at SHA1, card in Docs; the docs shift starts at SHA2 with
   `verdictDiffs=[{from:SHA1,to:SHA2,paths:['src/a.ts']}]`: the card is in `build`, `EvidenceLapsed` names
   `src/a.ts`, there is a thread line, the shift is released, and the finalize request queues no `finalize.execute`.
2. The same move with `paths:['docs/a.md']`: verdicts kept, `reviewed_sha = tested_sha = SHA2`, one "kept" line.
3. Test-only move after the pass (`e2e/x.spec.ts`): review kept, `TestPassLapsed` → `test_deploy`.
4. Base merge (`rebased: true` at `finalize`, diff includes base code) → Build. Force-push or rewrite: the diff
   `error` "commit not in this clone" → lapse with reason. A sign-off rewrite (empty `paths`) → kept.
5. Gate defence in depth: set `head_sha = SHA2` directly in SQL (no shift), then `POST /finalize`, BA finalize and
   requirement-gap "finish anyway" are each refused, the card goes back, and no execute is queued.
6. Owner decide with `reviewed_sha ≠ head_sha` → `'stale'`, card to Build.
7. A review verdict with `msg.headSha ≠ start_sha` is refused and no `ReviewApproved` is recorded.
8. `ReviewApproved.sha`/`TestPassed.sha` are recorded and shown in the card DTO `lean.reviewedSha`/`testedSha`.
9. `headMoved` on an owner-approval card → Build (update the existing `code-v6` expectation if one asserts owner
   approval).

Shared, `packages/shared/test/non-code-paths.test.ts`: `docs/evil.ts`, `docs/conf.py` and `docs/x.json` are code;
`docs/a.md`, `docs/img/a.png` and `CHANGELOG.md` are non-code; the test classifier blocks e2e and unit tests.
Server `owner-approval-carry.test.ts`: renamed `src/a.ts`→`docs/a.md` (both paths) lapses; `docs/a.ts` lapses.

Runner: `approval-diff` over a force-pushed (unrelated) history lists the tree diff, and a gc'd `from` gives `error`.
The report attach sets `headSha` for a reviewer outcome. `pr-review-run.test.ts`: on `head_moved` the poster is never
called (assert `post` not invoked).

Mutation proof (hand-off shows both runs): (a) make `verdictLapse` return null → tests 1/5/6 fail; (b) make
`reviewCarry` always kept → tests 1/4 fail; (c) remove the `msg.headSha` check → test 7 fails; restore. Then run the
full server, shared and runner unit suites (`--blame-hang-timeout` style limits; no E2E).

## Risks

- **Owner-visible changes**: (1) a non-document file under `docs/` now lapses the owner approval; (2) `headMoved` at
  execute sends owner-approval cards to Build; (3) a post-review base merge or rebase sends the card back to Build;
  (4) a test-file change after the test pass sends it back to Test deploy.
- **Older runners** send no `verdictDiffs`. Every post-review head move then lapses the review (fail closed, with the
  reason "update the runner"). This is the same policy as GWP-79. Runner and server ship together.
- `EvidenceLapsed` increments `rework_round`, and so counts against the rework cap (GWP-316). This is the existing
  behaviour of every evidence lapse, not new.
- Overlaps: `approval.ts` (GWP-316 edits `sendBackStep`; this card touches only `decide`); the runner
  `supervisor.ts` report attach and the shift start (GWP-317 works on the guard and the read-only role paths, the same
  file but other functions). Merge carefully.
- In-flight cards: the `COALESCE(p.sha, head_sha)` fallback binds verdicts recorded before the change, so cards
  already past review are gated too.

## Gaps not fixed here

- **Classic workflows (code v5 and earlier) track no head commit.** `head_sha` is null, there is no `expectedSha`, and
  their finalize stage rebases (`rebaseBefore: true`), so no verdict is bound to a commit there. Binding them means
  bringing lean head tracking to those workflows, which is too large for this card. Filed as a high-priority backlog
  suggestion.
- The PR review post has no check that the PR head is still the reviewed commit. It is posted as a COMMENT on that
  commit and never approves, so it is not a bypass. No card needed.
