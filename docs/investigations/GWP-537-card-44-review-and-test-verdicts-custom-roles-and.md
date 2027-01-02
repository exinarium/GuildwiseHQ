# Review and test verdicts: custom roles and lapsed reviews (design)

Base: `development` at 3240e9916. Areas: `apps/runner`, `apps/server`, `packages/shared`.

## The questions

1. **R1.** Since verdicts must carry a head commit (`verdict_head_missing`), the runner attaches the head only for the
   built-in `pre_reviewer`, `reviewer` and `tester` roles. How can every review or test stage get a head, whatever role
   works it, without a list of role names?
2. **R2.** A lean card that the owner moves to Finalize by hand after its review lapsed (head set, no reviewed commit)
   still lands. How do we refuse it the way classic workflows do?
3. **R3.** Does the conflict and merge-review path move the reviewed commit to the resolved merge, so the R2 gate does
   not send it back? The card asks us to check this before changing the gate.

## Findings

### F1. The runner decides by role, the server decides by stage and outcome event

Runner, `apps/runner/src/shifts/supervisor.ts:8032`:

```ts
if (toSend.kind === 'outcome' && s.worktree && isVerdictRole(msg.agent.roleKey)) {
  const role = msg.agent.roleKey === 'tester' ? 'tester' : 'reviewer';
  const bound = await this.boundVerdictHead(s, role, attach);
```

`isVerdictRole` (`packages/shared/src/cards/lean-v6.ts:113`) is the list `pre_reviewer, reviewer, tester`.

Server, `apps/server/src/commands/shifts.ts:1192` (`verdictKindOf`), called from `applyShiftReport` (`:391`):

```ts
if (!hasVerdictStages(def)) return null;                         // custom, research, feed, business: no verdicts
if (event === 'ReviewApproved' || REVIEW_STAGES.has(stage)) return 'review';   // pre_review, review, merge_review
if (event === 'TestPassed' || event === 'TestFailed' || stage === 'test') return 'test';
return null;
```

The server asks for a head per outcome: by the stage id, or by the outcome's event, and only on workflows that have
verdicts. So a custom role on a review or test stage sends no head, and the server refuses every verdict it sends. The
runner can't apply the same rule by itself: the shift brief does not carry the outcome's `event`, and it does not say
whether the workflow has verdicts. Brief outcomes are `{ id, label, kind, data }`
(`packages/shared/src/protocol/runner.ts:392`, built in `apps/server/src/runner-gateway/brief.ts:466`).

Two smaller points about the current runner code:

- The `tester` path (`testerMeasuredTip`) reads the card branch ref from the clone and records it as the verdict tip. This
  is there because the tester commits specs. A role that may not commit has nothing to measure. For such a role the
  stricter `reviewer` path (the record must still be the start commit) is the safe one.
- Built-in roles at a stage that gives no verdict also go through `boundVerdictHead` today. The known case is the tester
  working the Build stage of a tests-only card. The server does not ask for a verdict head there. That handoff already
  carries `headSha` from `computeCardDiff` (`supervisor.ts:7977`), and the shift-end tip record (`supervisor.ts:3490`)
  stays as it is.

### F2. The lean landing gate lets "head set, no reviewed commit" through

`landingCheck(card, classic)` (`apps/server/src/commands/verdict-binding.ts:144`) returns `ok` for every non-classic card
once `verdictLapse` finds nothing. `verdictLapse` only compares commits that are set, so `head_sha = A, reviewed_sha = NULL`
passes. A reviewed commit that differs from the head is already a lapse (`verdictLapse`, `verdict: 'review'`). The only
gap is the missing reviewed commit.

`classic = false` covers two different things today: lean cards, and cards on workflows with no verdicts (custom, research,
feed, business, investigation-only). The second group must keep landing with no reviewed commit. So the gate needs a third
state, not "not classic means lean".

Every path that lands a card goes through `landingCheck` first. The five callers are:

- `requestFinalize` (`finalize.ts:650`), the manager's Finalize button
- `resolveLargeMergeIn` (`finalize.ts:753`), unless the desk passes `expectedSha`
- `resolveRequirementGapIn` (`finalize.ts:919`)
- `baFinalize` (`ba-finalize.ts:131`)
- `finalizeTail`, reached only through the three callers above that run the check first

A hand move is `CardMovedByManager`. It has no verdict gate of its own (`commands/cards.ts`), so the landing gate is the
right and only place for the fix.

### F3. The conflict path does not move the reviewed commit today (a hidden bug)

How the lean conflict path works today (`code-v6` and later):

1. The merge at Finalize conflicts. `FinalizeConflictHeld` keeps the card in Finalize. DevOps resolves the conflict in a
   scratch worktree (`conflict/<REF>-aN`).
2. `unparkPass` (`dispatcher/bottleneck.ts:102`) writes `ConflictResolutionRecorded` and
   `StageCompleted finalize → merge_review`.
3. When the merge-review shift starts, `leanHeadEvents` (`shifts.ts:1446`) sees the head at the resolved merge B, while
   the reviewed commit is A. It computes `reviewCarry(A → B)`. The merge brings in the base branch's code, so the carry is
   `kept: false`, and the event is `CardHeadObserved{source:'conflict', review:{kept:false}}`. The projection
   (`projections/code-v6.ts:123`) moves `reviewed_sha` only when `review.kept` is true, so **`reviewed_sha` stays at A**.
   Only the build evidence follows the head (the `source === 'conflict'` branch at `code-v6.ts:99`).
4. The merge reviewer approves. On v6 that outcome is `StageCompleted` (`code-v6.ts:216`), not `ReviewApproved`. Only the
   `ReviewApproved` projection sets `reviewed_sha` (`projections/cards.ts:673`). **Nothing moves the reviewed commit to B.**
5. The card goes to `test_deploy` and then `test`. The test pass is refused by `verdictHeadProblem` (`shifts.ts:1228`):
   "the review is for A but the tests started at B". If the card did reach Finalize, `verdictLapse` would send it back as a
   lapsed review.

The only test of this path, `code-v6-more.test.ts:188`, stops at `test_deploy` and does not check `reviewed_sha`, so
nothing catches this. The decision that "the resolved merge becomes the reviewed commit" is not in the code on
`development`, so this card has to build it. Without it, acceptance criterion 9 fails today, with or without the R2
change.

## Options

### R1: how the runner learns that an outcome is a verdict

| Option | What it does | For | Against |
|---|---|---|---|
| A. Runner's own stage list | Bind when `brief.shift.stage` is `pre_review`, `review`, `merge_review` or `test` | No protocol change | Misses event-based verdicts (`ReviewApproved` or `TestPassed` on a stage with another id in a variant). Would send a head on a custom workflow's `review` stage, where the server expects none. Two copies of the rule. |
| **B. Server says it in the brief (recommended)** | Each brief outcome carries `verdict: 'review' \| 'test' \| null`, computed by the server's own `verdictKindOf`. The runner binds when it is set. When it is absent (an older server), the runner falls back to option A. | One rule, owned by the server. Exact per outcome. Covers variants and custom stage ids. | One additive, optional protocol field |
| C. Keep the role list and add a custom-role check | – | – | Breaks the constraint "never by role names" |

### R2: where the lean rule lives

| Option | For | Against |
|---|---|---|
| **A. A three-state binding (`'classic' \| 'lean' \| 'none'`) passed to `landingCheck` (recommended)** | One workflow load. The classic branch stays as it is. Workflows with no verdicts stay `none`. | Five call sites and the unit tests change from a boolean to the new state |
| B. A separate `leanBound()` and a third boolean argument | Smaller diff per call site | Loads the workflow twice per landing. Two booleans that could both be true. |

### R2: where a refused lean card goes

The card text says "goes back to review" and also "refuse it the way the classic workflow does". The classic route is
`EvidenceLapsed`, which takes the card to **Build** with "fresh evidence and a new review"
(`verdictLapsedEvents`, `projections/code-v6.ts:147`). Sending the lean card straight to Pre-review or Review would need
a new move event. It would also be unsafe: a hand-moved card may have no build evidence, or evidence for another commit,
and a pre-review approval does not check that (`reviewShaProblem` returns null when there is no evidence).
**Recommendation: use the classic route.** The card goes back to Build, which leads straight to Pre-review and Review
again, and the thread says so. The card is reviewed again before it can land, which is what the owner wants. I flag this
reading in the handoff so the BA and the tester read acceptance criterion 6 as "sent back to be reviewed again".

### R3: how the merge-review approval records the reviewed commit

| Option | For | Against |
|---|---|---|
| **A. Optional `reviewedSha` on `StageCompleted`, set when a `merge_review` stage completes with a success outcome (recommended)** | Additive and optional (no DB change). Older events replay as they did. The commit is `verdictSha(card, shift)`, the resolved merge the reviewer read, already checked against the reported head by `verdictHeadProblem`. | Touches the general `StageCompleted` projection |
| B. Emit `ReviewApproved` from the merge review | Reuses the projection | Counts as a review approval. Changes the approval count, the risk merge and the owner-approval decision, and moves the card's stage logic. Too much side effect. |
| C. A new event `MergeReviewApproved` | Clean name | A new event type, its registration and its projection, for one column |

## Design

### R1: verdict heads by stage (runner and server, shared rule)

**packages/shared**

- Move `verdictKindOf` and `REVIEW_STAGES` from `apps/server/src/commands/shifts.ts` to `packages/shared/src/workflows/legacy.ts`,
  next to `hasVerdictStages`. The signature stays the same, plus a type `VerdictKind = 'review' | 'test'`. Export them
  from the package index. Keep `shifts.ts` importing them, so `verdictHeadMissing`, `reviewShaProblem`,
  `verdictHeadProblem` and `leanHeadEvents` keep working. If moving `REVIEW_STAGES` breaks imports, the server may
  re-export it.
- Add `verdictKindOfStage(stage: string): VerdictKind | null`, the stage-id part only (`REVIEW_STAGES` → review,
  `test` → test). It is the runner's fallback for older servers.
- `ShiftBriefSchema.shift.outcomes[]`: add `verdict: z.enum(['review', 'test']).nullable().optional()`. Absent means an
  older server. `null` means the outcome is not a verdict.
- `isVerdictRole` and `VERDICT_ROLE_KEYS`: drop the runner's use of them. Remove them once the server test helper (below)
  stops using them. Grep shows these two are the only users.

**apps/server**

- `runner-gateway/brief.ts:466`: add `verdict: verdictKindOf(wf.definition, stage.id, o.event)` to each outcome. The
  role preview (`commands/role-preview.ts:56`) does not need it.
- `test/helpers/fake-runner.ts:205-220`: bind the head the way the real runner does. Remember
  `brief.shift.outcomes` from `shift.start` per shift (next to `shiftRoles`). Bind when the outcome named by
  `report.outcomeId` has a non-null `verdict`, and do not look at the role. Server tests that relied on the old role-based
  binding at a stage with no verdict will show up here. Fix them to pass `headSha` explicitly, as the build handoffs
  already do (`leanAttach`).

**apps/runner** (`shifts/supervisor.ts`, `submitOnce`)

Replace the role check with a helper (unit-testable, in the supervisor file or a small `shifts/verdict-kind.ts`):

```ts
/** Which verdict this report is: the server's word for the outcome, else (an older server) the stage. */
export function reportVerdictKind(brief: ShiftBrief, outcomeId: string): VerdictKind | null {
  const o = brief.shift.outcomes.find((x) => x.id === outcomeId);
  if (o && o.verdict !== undefined) return o.verdict;
  return verdictKindOfStage(brief.shift.stage);
}

// in submitOnce
const kind = toSend.kind === 'outcome' && s.worktree ? reportVerdictKind(msg.brief, toSend.outcomeId) : null;
if (kind) {
  // a test verdict of a role that commits measures its own commits; anyone else must still be at the start commit
  const path = kind === 'test' && msg.agent.permissions.mayCommit ? 'tester' : 'reviewer';
  const bound = await this.boundVerdictHead(s, path, attach);
  if ('refused' in bound) return rejected(bound.refused);
  attach = { ...attach, headSha: bound.headSha };
}
```

- Keep the `s.worktree` condition. A shift with no worktree still sends nothing, and the server refuses it as it does
  today.
- `boundVerdictHead` and `testerMeasuredTip` do not change. The moved-head and unknown-head handling therefore applies
  to every role in the same way (acceptance criterion 3).
- `verdictMovedText(err, role)` takes the path name, so a custom test role reads "the test" and a custom review role
  reads "the review". That is the right wording.
- Update the comment above the block. It should say that verdicts are decided by the stage or outcome, not the role.

How the built-in roles come out (acceptance criterion 4):

| Built-in role | Before | After |
|---|---|---|
| reviewer, pre_reviewer at `pre_review`, `review` or `merge_review` | reviewer path | reviewer path |
| tester at `test` (`mayCommit` true) | tester path | tester path |
| tester at the Build stage of a tests-only card | tester path, no verdict | **no binding**. The handoff keeps `computeCardDiff`'s `headSha`. Intended: no verdict head where the server expects none (acceptance criterion 5). |

### R2: the lean landing gate (server)

`apps/server/src/commands/verdict-binding.ts`:

```ts
export type LandingBinding = 'classic' | 'lean' | 'none';

/** How a card's landing is bound to its verdicts: classic (v1 to v5), lean team (v6 and later), or not at all. */
export async function landingBinding(db: Queryable, card: Row): Promise<LandingBinding> {
  if (!card.workflow_version_id || card.investigation_only === true) return 'none';
  const wf = await loadWorkflowById(db, card.workflow_version_id as string);
  if (!wf) return 'none';
  if (isClassicVerdictWorkflow(wf.definition)) return 'classic';
  // lean: only when the workflow has a review verdict to bind to (a variant without a review stage is not refused)
  return isLeanTeamWorkflow(wf.definition) && hasReviewVerdict(wf.definition) ? 'lean' : 'none';
}
```

- `classicBound` stays as it is, because `keepsReviewedCommit` and `shifts.ts:1429` use it. It may become
  `(await landingBinding(db, card)) === 'classic'`.
- `hasReviewVerdict(def)` means some outcome has the event `ReviewApproved`. Put it next to `hasVerdictStages` in
  `legacy.ts`.
- `landingCheck(card, binding: LandingBinding)`:

```ts
const lapse = verdictLapse(card);
if (lapse) return { kind: 'lapsed', lapse };
if (binding === 'none') return { kind: 'ok' };
if (binding === 'lean') {
  const head = card.head_sha as string | null;
  // lean team: a head with no reviewed commit (the review lapsed, or the card was moved past it by hand) does not land
  if (head && !card.reviewed_sha)
    return { kind: 'lapsed', lapse: { verdict: 'review', boundSha: head, actualSha: head }, unreviewed: true };
  return { kind: 'ok' };                       // as before: no expected commit of its own
}
// classic: unchanged
```

- Extend `LandingCheck` so the lapsed variant can carry `unreviewed?: true`. In `landingLapseEvents`, pass a cause with a
  lean-specific text. Do not reuse "the review recorded no commit", which is wrong here. Suggested text for the
  `verdictLapsedEvents` message when `cause.unreviewed`:
  `"${ref} has no review approval for its current commit ${head10} (the review lapsed or the card was moved past it by hand), so nothing was merged. The card goes back to Build for fresh evidence and a new review."`
  The `EvidenceLapsed` payload stays as it is, plus `reason: 'no review approval for the current commit'`. The payload
  already takes an optional `reason`.
- Call sites change from `landingCheck(card, await classicBound(tx, card))` to
  `landingCheck(card, await landingBinding(tx, card))`. They are at `finalize.ts:650`, `:753` and `:919`, and
  `ba-finalize.ts:131`. Leave the `unbound` handling as it is (classic only).
- `ba-finalize.ts:139-147`: the success message for `check.unreviewed` should read something like: "Recorded. No review
  approval is recorded for the current commit, so nothing was merged: the card went back to be built and reviewed again.
  Finish now."
- `requestFinalize` returns `gate: 'verdict_lapsed'` for this case. That is the existing value for a lapsed review, so the
  API shape does not change.

Not changed on purpose (outside the card): a lean card with no head at all, and a lean card that is reviewed but not
tested. Both are listed under "Follow-ups".

### R3: the merge review records the resolved merge as the reviewed commit (server)

- `packages/shared/src/events/card.ts:406`, `StageCompleted`: add `reviewedSha: z.string().max(64).optional()`, with a
  doc comment: "A merge review's approval: the resolved merge it read becomes the reviewed commit."
- `apps/server/src/commands/shifts.ts:1030`, where `main = mk({ type: 'StageCompleted', ... })` is built: when
  `card.stage === 'merge_review' && outcome.kind === 'success'`, add
  `reviewedSha: verdictSha(card, shift)` to the payload when it is non-null. `verdictHeadProblem` has already
  checked that the reported head is the commit read.
- `apps/server/src/projections/cards.ts:779`, `StageCompleted`: when `p.reviewedSha` is set, run
  `UPDATE cards SET reviewed_sha=$2 WHERE id=$1` before the move.
- Optional, for the thread: no extra message. The `unparkPass` text already says "the earlier approvals stand".

After this, `reviewed_sha` is B when the card enters `test`. The test pass binds `tested_sha` to B, and at Finalize
`verdictLapse` finds nothing. The new lean rule also passes, because the reviewed commit is set and equals the head. The
merge then lands. A merge reviewer who sends the resolution back (`changes`) goes to Build as before.

## Files to change

| File | Change |
|---|---|
| `packages/shared/src/workflows/legacy.ts` (+ index export) | `verdictKindOf`, `REVIEW_STAGES`, `verdictKindOfStage`, `hasReviewVerdict`, type `VerdictKind` |
| `packages/shared/src/protocol/runner.ts` | brief outcome `verdict` (nullable, optional) |
| `packages/shared/src/events/card.ts` | `StageCompleted.reviewedSha` (optional) |
| `packages/shared/src/cards/lean-v6.ts` | remove `VERDICT_ROLE_KEYS` / `isVerdictRole` once unused |
| `apps/runner/src/shifts/supervisor.ts` | `reportVerdictKind` + the stage-based binding in `submitOnce` |
| `apps/server/src/runner-gateway/brief.ts` | `verdict` on each outcome |
| `apps/server/src/commands/shifts.ts` | import the moved helpers; `reviewedSha` on a merge-review `StageCompleted` |
| `apps/server/src/projections/cards.ts` | `StageCompleted` sets `reviewed_sha` when given |
| `apps/server/src/commands/verdict-binding.ts` | `LandingBinding`, `landingBinding`, `landingCheck` lean branch, `unreviewed` wording |
| `apps/server/src/commands/finalize.ts`, `ba-finalize.ts` | call `landingBinding`; BA message |
| `apps/server/test/helpers/fake-runner.ts` | bind by the brief outcome's `verdict` |
| `apps/runner/test/fixtures.ts` | let `makeShiftStart` take a custom role (clone a built-in definition under another key, for example `security_reviewer` with `mayCommit` false, `qa_runner` with `mayCommit` true) and an outcome `verdict` |

No DB schema change and no migration. The event change is an additive optional field.

## Tests, mapped to the acceptance criteria

| # | Acceptance criterion | Test (where) |
|---|---|---|
| a | 1. Custom role on a review stage: head bound, accepted | runner `verdict-head-supervisor.test.ts`: custom review role (`mayCommit` false) at `review`, outcomes with `verdict: 'review'`, approve. `headSha` equals the start commit. Server (`code-v6.test.ts` or a new `verdict-custom-role.test.ts`): a lean project whose review stage is claimed by a custom role. `fake-runner` binds through the brief's `verdict`; approval accepted; card moves on. Also check that `rev.start.brief.shift.outcomes` carries `verdict: 'review'`. |
| b | 2. Custom role on a test stage: measured head | runner: custom role with `mayCommit` true at `test`. Commits a spec, passes. `headSha` is the measured tip and the tip is recorded. Plus a `mayCommit` false custom role at `test`: the reviewer path (start commit). |
| c | 3. Moved or unknown head for a custom role | runner: the T7 and T8 cases repeated with the custom review role and the custom test role. Same refusal text, nothing sent. |
| d | 4. Built-ins unchanged | the existing `verdict-head.test.ts` and `verdict-head-supervisor.test.ts` pass unchanged. The fixtures send no `verdict`, so the stage fallback applies. Add one case per built-in with `verdict` set by the brief. |
| e | 5. No head on other stages | runner: T12 stays. Add a builder `handoff` with `verdict: null` and a custom role at a custom stage with `verdict: null`: no `headSha` from the verdict path. Shared unit test for `reportVerdictKind` (server word wins; `null` means none; absent falls back to the stage). |
| f | 6. Lean hand-moved card with no reviewed commit | server `verdict-binding.test.ts`: `landingCheck({head:A, reviewed:null}, 'lean')` is lapsed and `unreviewed`. Rewrite the existing "lean team: the same decision as verdictLapse" case for `'none'`. DB test (`finalize.test.ts` or `code-v6.test.ts`): a lean card reaches Build with a head, `CardMovedByManager` to Finalize, then `POST /finalize` returns `gate: 'verdict_lapsed'`. Stage `build`, an `EvidenceLapsed` event, a thread message with the new text, and no `finalize.execute`. The same case through the BA (`ba-finalize.test.ts`). |
| g | 7. Lean reviewed and approved card still lands | DB test: the normal lean flow to Finalize (reviewed = head) queues `finalize.execute`, both by hand and through the BA. |
| h | 8. Classic unchanged | `verdict-binding-classic.test.ts` unchanged (call sites pass `'classic'`). `landingBinding` gives `'classic'` for v5 and `'none'` for investigation-only, research and custom workflows. |
| i | 9. Conflict path lands | extend `code-v6-more.test.ts:188`. After the merge-review approval at B, `reviewed_sha` = B. Then test at B (`Tess` passes), the card reaches Finalize, `POST /finalize` queues `finalize.execute`, and no `EvidenceLapsed` event is written. Plus a projection test that `StageCompleted` with no `reviewedSha` leaves `reviewed_sha` alone (replay of older events). |

Suites: `apps/runner` (unit), `packages/shared` (unit), `apps/server`. The server suites need Postgres. If the build
sandbox has none, list these files for the tester: `verdict-binding*.test.ts`, `finalize.test.ts`, `ba-finalize.test.ts`,
`landing.test.ts`, `code-v6*.test.ts`, `lean-role-bump.test.ts`, and every suite that uses `fake-runner`'s head binding.
End to end, for the tester: a lean workflow with a custom review role and a custom test role takes a card through to
landing. A card whose review lapsed, moved to Finalize by hand, goes back to Build and is reviewed again.

## Risks

- **Fake-runner change.** Server suites that relied on the role-based head may fail at stages with no verdict. The fix is
  in the test (pass `headSha` explicitly), never by loosening the server.
- **Mixed versions.** A new runner with an older server falls back to the stage ids, which is close to the server rule. A
  new server with an older runner: the older runner ignores `verdict` (`ShiftBriefSchema` is not strict, so unknown
  keys are stripped) and keeps the role list, as today.
- **Tester at a stage with no verdict.** The tester no longer goes through `boundVerdictHead` at the Build stage of a
  tests-only card. This is intended and covered by acceptance criterion 5. The build handoff keeps its measured
  `headSha`.
- **Lean cards with no review stage.** `hasReviewVerdict` keeps a lean variant without a review stage from refusing every
  landing.
- **Owner approval on the conflict path** (outside this card). The owner approval follows changed paths. A merge that
  brings code lapses it at landing as it does today, which is a different gate from the review lapse.

## Follow-ups (not in this card)

- A custom role's review approval at `review` skips the runner's risk-call and checklist rule (`review-report-rules.ts`
  checks `roleKey === 'reviewer'`). A custom test role's E2E resolution is not recorded (`shifts.ts`
  `agent.role_key === 'tester'`). Both should also decide by stage.
- A lean card with no head at all lands as before. A lean card that is reviewed but not tested (moved past Test by hand)
  lands as before.
