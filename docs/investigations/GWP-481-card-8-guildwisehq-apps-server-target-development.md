# GWP-481: Review and test verdicts are always bound to a commit

## Question

GWP-318 bound lean (code v6 and later) verdicts to a commit. GWP-360 added head tracking and the landing gate for classic workflows (code v1 to v5 and variants on them). Two gaps are left:

1. The server still accepts a review or test verdict that arrives **without** a head commit (`headSha`). `verdictHeadProblem` (`apps/server/src/commands/shifts.ts`) only compares a reported head with the commit the shift read. A missing head passes as "an older runner".
2. It is not confirmed that every active project on a classic workflow is either moved to lean or covered by the classic gate.

What has to change so that the server never accepts an unbound verdict, and no project can merge code that differs from the reviewed and tested commit?

## Findings

### R5: the verdict entry points (base `ca800b065`)

This table is also posted on the card thread.

| Entry point | Lean (v6+) | Classic (v1 to v5, variants) | Head enforced today? |
|---|---|---|---|
| `applyShiftReport`, review **success** (`pre_review`, `review`, `merge_review`) | `reviewShaProblem` (evidence = head = commit read), then `verdictHeadProblem` | `verdictHeadProblem` (classic has no build evidence) | **No.** A reported head that differs from `start_sha` is refused. A missing head passes (`now && read && now !== read`). Nothing is checked while `card.head_sha` is null. |
| `applyShiftReport`, test **pass** | `verdictHeadProblem`: `reviewed_sha` vs `start_sha` | same | **No.** The reported head is never required. `TestPassed.headSha` (and so `tested_head_sha`) is just left out. |
| `applyShiftReport`, review/test **failure** (`ChangesRequested`, `TestFailed`) | no head check | no head check | **No.** `verdictHeadProblem` runs only for `outcome.kind === 'success'`. |
| `applyShiftReport`, docs/finalize success | `verdictLapse` | `verdictLapse` once a head is recorded | Yes (commit compare). |
| `approval.ts` `decide` (owner approval) | `verdictLapse` + approved sha vs head | n/a (no `owner_approval` stage) | Yes. |
| `requestFinalize` | `landingCheck` → `verdictLapse`; `queueExecute` sends `expectedSha = head_sha` when build evidence exists | `landingCheck`: fails closed with no review commit; `expectedSha` bound | Yes. |
| `resolveRequirementGapIn` | `landingCheck` | `landingCheck` | Yes. |
| `baFinalizeEvents` | `landingCheck` | `landingCheck` | Yes. |
| `resolveLargeMergeIn` | **no lapse re-check**: relies on `opts.expectedSha` or `queueExecute`'s `head_sha` | `landingCheck` re-run | Lean: only in theory a gap, because the head cannot move while the card waits (no shift runs). Closed here for parity. |
| `test-environments.ts` `startTestRunIn` | deploys `head_sha` and restarts an environment at another commit | `keepsReviewedCommit`: no rebase | Not a verdict gate. |
| `dispatcher/claim.ts` | no rebase after the review (definition) | `isClassicVerdictWorkflow` suppresses `rebaseBefore` after the review | Not a gate. |
| `queueExecute` → runner `finalize.execute` | the runner lands only `expectedSha`, and another tip returns `headMoved` | same | Yes. |
| Runner `boundVerdictHead` (`supervisor.ts:7808`) | binds `reviewer` and `tester` outcomes to the TipStore tip, or refuses | same | **Gap:** a hired **`pre_reviewer`** (role key `pre_reviewer`, `code-v6.ts` `pre_review.claimRole`) gets no head at all. |

### Consequences for the design

- **The server change alone would block every lean pre-review.** The runner attaches a head only for role keys `reviewer` and `tester`. In a lean project with a hired pre-reviewer, every `pre_review` report arrives without `headSha`. A server that refuses headless review verdicts would refuse all of them. So the runner must bind `pre_reviewer` outcomes too. Without a hired pre-reviewer, the fallback `reviewer` claims the stage and is already bound.
- **Most server suites report verdicts without a head.** `FakeRunner.report` (`apps/server/test/helpers/fake-runner.ts:198`) sends only what the test passes, and `leanPipeline.runAt(..., approve(), {}, SHA1)` passes no `headSha`. The real runner always attaches one, so the fake runner must do the same, or every classic and lean suite that approves or passes breaks.
- **Classic coverage holds by definition, with no per-project list needed for safety.** `classicBound` decides from each card's pinned `workflow_version_id`. `isClassicVerdictWorkflow` is "not lean, and a stage has a `ReviewApproved`/`TestPassed` outcome". It covers built-in `code` v1 to v5 and every project variant on them. Research, feed, business and custom workflows have no verdict outcome, so they have no verdict to bind. `code` v6 to v9 are lean (v7 to v9 spread v6). Every project still on a classic definition (as its new-card workflow through a classic variant, or through cards pinned in flight) is on the gate path. None needs migrating.
- **Migration to lean (R3 a) is not recommended.** GWP-360 compared the two routes: migrating needs the same head bootstrap, moves in-flight cards across stage semantics (`test_deploy`, `envStrict`, `owner_approval`, `pre_review`) and rebases variants into drafts. The constraint "must not lose in-flight cards" is met only by gating. This card keeps route (b), the classic gate, for every classic project.
- **The landing gates already refuse a head mismatch for lean and classic.** Existing tests cover it: `verdict-binding-classic.test.ts` ("a code change after the review makes finalize refuse", "a test pass at an older commit … finalize refuses it"), and `code-v6.test.ts` gate tests from GWP-318 (`requestFinalize` → `gate: 'verdict_lapsed'` for a code move and for a test-only move). AC5 therefore needs no product change: tests only, plus the `resolveLargeMergeIn` parity fix.

## Options

| | A. Refuse in `verdictHeadProblem` only (server) | B. Server refusal + runner binds `pre_reviewer` + fake runner attaches heads | C. Exempt `pre_review` on the server |
|---|---|---|---|
| Fail closed for every verdict | yes | yes | no: a pre-review verdict could be unbound |
| Lean pre-review keeps working | **no**, refused on every runner | yes, after the runner update | yes |
| Test suites | most break | keep working | keep working |
| Older runners in the field | refused (headless) | a runner older than this change refuses the pre-review until it updates. The message says "update the runner", as `leanHandoff` already does | unaffected |

**Recommendation: B.** It is the only option that is fail-closed and keeps lean pre-review working. The version-skew window is the same as the existing precedent: `leanHandoff` refuses a build handoff without `headSha` with "update the runner". Runners update themselves daily.

## Design

### 1. Shared: one reason code and one role list (`packages/shared/src/cards/lean-v6.ts`)

```ts
/** The stable reason code of a review or test verdict that arrived without the commit it is for. */
export const VERDICT_HEAD_MISSING = 'verdict_head_missing';
/** The roles whose outcomes are verdicts the runner binds to the card branch tip. */
export const VERDICT_ROLE_KEYS = ['pre_reviewer', 'reviewer', 'tester'] as const;
export const isVerdictRole = (roleKey: string): boolean =>
  (VERDICT_ROLE_KEYS as readonly string[]).includes(roleKey);
```

Export both from the shared index, the same way the `HANDOFF_CHECK_ROLES` neighbours are exported.

### 2. Protocol: carry the code (`packages/shared/src/protocol/runner.ts`, `ShiftReportResultSchema`)

Add `code: z.string().optional()`, documented as "a stable reason code of a refusal (for example `verdict_head_missing`)". This is additive: the schema is a non-strict `z.object`, so an older runner drops the field. In `apps/server/src/commands/shifts.ts` `ReportResult`, add `code?: string`. In `apps/server/src/runner-gateway/handlers.ts:446`, pass `code: r.code` through (only when it is set).

### 3. Server: refuse a headless verdict (`apps/server/src/commands/shifts.ts`)

Add the pure helpers next to `verdictHeadProblem`. Export them for the unit tests.

```ts
export type VerdictKind = 'review' | 'test';

/** Which verdict an outcome report is on a workflow with verdicts (lean or classic); null for every other report. */
export function verdictKindOf(
  def: Pick<WorkflowDefinition, 'stages'>,
  stage: string,
  event: string,
): VerdictKind | null {
  if (!hasVerdictStages(def)) return null; // research, feed, business, custom: no verdicts
  if (event === 'ReviewApproved' || REVIEW_STAGES.has(stage)) return 'review';
  if (event === 'TestPassed' || event === 'TestFailed' || stage === 'test') return 'test';
  return null;
}

/** A review or test verdict must name the commit it is for: no head, no verdict (fail closed, never filled in here). */
export function verdictHeadMissing(card: Row, kind: VerdictKind | null, reported: string | undefined): string | null {
  if (!kind || shaOrNull(reported)) return null;
  return `${VERDICT_HEAD_MISSING}: the ${kind} verdict for ${card.ref} arrived without the head commit it is for, so it is not recorded and ${card.ref} stays in ${card.stage}. Send the verdict again; the runner attaches the head of the card branch (if it keeps failing, update the runner on this workstation)`;
}
```

In `applyShiftReport`, right after `mk` is defined and **before** the `reviewShaProblem` block (today line 385), run the check for **every** outcome kind (success and failure):

```ts
// Every review or test verdict names the commit it is for: one without a head is refused (lean and classic).
const missingHead = verdictHeadMissing(card, verdictKindOf(wf.definition, card.stage, outcome.event), msg.headSha);
if (missingHead) return { accepted: false, code: VERDICT_HEAD_MISSING, error: missingHead };
```

Nothing has been appended at that point, so no verdict event is stored and the card does not move (R2). The planner branch above it (`returnToSpecIn`) runs only for `claimRole === 'planner'`, which is never a verdict stage.

`verdictHeadProblem` (the moved-head and review-mismatch checks) stays where it is and keeps its behaviour for verdicts that carry a head (AC3). Update its doc comment: drop "older runners (no reported head) are not checked" and say that a verdict without a head never reaches it (`verdictHeadMissing`). Keep the `!card.head_sha` early return: it only skips the comparison, not the requirement.

`hasVerdictStages` is already exported from `@aom/shared` (`workflows/legacy.ts`). Do not add a second classification.

Not affected (R4): `comment`, `question`, `answer`/`escalate` reports return before this point. Builder, architect, docs, BA, planner, DevOps and CEO reports are at stages that are neither review stages nor `test`, with no verdict event. DevOps, question, BA-task, CEO and release-prep shifts return even earlier (`applyShiftReport` lines 269-273).

### 4. Server: lean parity in `resolveLargeMergeIn` (`apps/server/src/commands/finalize.ts:750`)

Run the landing check for every card when no passkey `expectedSha` was given, not only for classic:

```ts
let expectedSha = opts.expectedSha;
if (!expectedSha) {
  const check = landingCheck(card, await classicBound(tx, card));
  // lapsed / unbound branches unchanged
  expectedSha = check.kind === 'ok' ? check.expectedSha : undefined;
}
```

For lean, `landingCheck` is `verdictLapse` and `ok` has no `expectedSha`, so `queueExecute` keeps its `head_sha && build_evidence` rule. `unbound` cannot happen for lean. Today's lean behaviour changes only when the verdicts no longer hold, and then the card is sent back instead of landed.

### 5. Runner: bind the pre-reviewer's verdict (`apps/runner/src/shifts/supervisor.ts:7808`)

Replace `(msg.agent.roleKey === 'reviewer' || msg.agent.roleKey === 'tester')` with `isVerdictRole(msg.agent.roleKey)`. Map the role for `boundVerdictHead`/`verdictMovedText`: `'tester'` stays `'tester'`, and every other verdict role is treated as `'reviewer'` (the texts say "the review"). Update the comment above it: "the server takes a verdict without a head" is no longer true, because the server refuses it (`verdict_head_missing`).

### 6. Test fixture: the fake runner attaches the head like the real one (`apps/server/test/helpers/fake-runner.ts`)

- Remember per shift what the runner saw: from each received `shift.start` frame, `shiftId → agent.roleKey`, and from `started(...)`, `shiftId → worktree.headSha`.
- In `report(shiftId, report, extra)`: when `report.kind === 'outcome'`, the role is a verdict role (`isVerdictRole`), and `extra` has **no own key** `headSha`, add `headSha` = the started head (fall back to `'abc1234'`, the default of `shiftHelpers.startShift`, when the shift started without a worktree).
- A test that needs a headless report passes `{ headSha: undefined }` explicitly (`'headSha' in extra`; JSON drops the value, so the server sees none).

This is test plumbing, not product behaviour. Builder-role reports are never touched, so the classic "no recorded head" tests (`verdict-binding-classic.test.ts:134-200`) keep their setup.

### 7. Docs

- `docs/ARCHITECTURE.md` §35, the "Evidence and the commit" and "Verdicts on classic workflows (GWP-360)" bullets: a review or test verdict (any outcome at `pre_review`/`review`/`merge_review`/`test`, or a `ReviewApproved`/`TestPassed`/`TestFailed` outcome, on a workflow with verdicts) without `headSha` is refused with `verdict_head_missing` (`shift.report.result.code`). `resolveLargeMergeIn` re-checks lean too. The runner binds `pre_reviewer`, `reviewer` and `tester` outcomes.
- `docs/RUNNER.md`, if it describes verdict binding: add `pre_reviewer`.
- `docs/USER-GUIDE.md`: no user-visible change beyond the refusal text. Mention it only if the verdict-binding paragraph names "older runners".

### Data model and API

- No migration and no new event.
- `ShiftReportResult.code` (optional, additive) and `ReportResult.code`.
- New shared exports: `VERDICT_HEAD_MISSING`, `VERDICT_ROLE_KEYS`, `isVerdictRole`.

## Acceptance criteria → design and tests

| AC | Design | Test (new unless noted) |
|---|---|---|
| Lean review verdict without headSha refused (code, card, kind, missing head), no event, card stays | §3 | `code-v6.test.ts` (or a new `verdict-head-missing.test.ts` on `createWorld({ lean: true })`): reviewer `approve()` and `changes` with `{ headSha: undefined }` → `accepted: false`, `code: 'verdict_head_missing'`, error contains the ref, `review`, `head commit`. No `ReviewApproved`/`ChangesRequested` event, and the card row `stage`/`reviewed_sha` are unchanged. Plus a `pre_review` report the same way |
| Lean test verdict (pass and fail) without headSha refused | §3 | same suite: tester `testPass()` and the `fail` outcome with `{ headSha: undefined }`; no `TestPassed`/`TestFailed`, `tested_sha` unchanged |
| Lean verdict with matching headSha accepted as today | §3 leaves `verdictHeadProblem` as it is; §6 attaches the started head | existing `code-v6*`, `verdict-binding`, `owner-approval-switches-lean` stay green; one explicit case: approve with `headSha = SHA1` → accepted |
| Classic: headless verdict refused with the same reason; with a head accepted | §3 (`verdictKindOf` is true for classic definitions) | `verdict-binding-classic.test.ts`: a review and a test pass with `{ headSha: undefined }` → refused with `verdict_head_missing`; the existing `reviewedAtSha1`/`testedAtSha1` (now with the auto head) prove acceptance |
| Finalize refused on head mismatch (reviewed or tested), allowed when both match, lean and classic | already built (GWP-318/360); §4 for `resolveLargeMergeIn` | existing: classic `verdict-binding-classic.test.ts:92,121,105`; lean `code-v6.test.ts` `verdict_lapsed` tests. New: lean desk-approved large merge (builder gated with `merge_push`) where `head_sha` was moved under it → `resolveLargeMergeIn` sends it back, no `finalize.execute` |
| No active project can merge a differing commit; thread lists classic projects and path | classic gate is by definition (Findings); route (b) for all | `isClassicVerdictWorkflow` unit check over every built-in `code` version (v1 to v5 true, v6 to v9 false) and a variant on v5. The thread list: see "Classic projects" below |
| Non-verdict reports unaffected | §3 placement and `verdictKindOf` | a builder handoff, a docs `done` and a BA `finalized` without `headSha` → accepted (classic suite); `verdictKindOf` unit cases for `build`, `docs`, `finalize`, `investigate` and a research definition → null |
| Tests fail with the check disabled | §3 | mutation proof: make `verdictHeadMissing` return null; the four refusal tests (lean review, lean test, classic review, classic test) must fail. Restore. Say so in the handoff |

Unit tests in `apps/server/test/verdict-binding.test.ts`: change "accepts … an older runner without a head" (line 143). `verdictHeadProblem(..., undefined)` may still return null (it only compares), but add `verdictHeadMissing` cases: null kind → null; `review`/`test` with `undefined`, `''` or `'not-a-sha'` → text starting with `verdict_head_missing:` naming the ref and kind; a valid sha → null.

Runner tests (`apps/runner/test/verdict-head-supervisor.test.ts`): a `pre_reviewer` approval carries `headSha` = the recorded tip, and a `pre_reviewer` report with no tip record is refused with nothing sent (mirror T6 and T8).

Suites to run: `verdict-binding`, `verdict-binding-classic`, `code-v6`, `code-v6-more`, `code-v6-deploy`, `owner-approval-switches-lean`, `agent-gates`, `finalize`, `ba-finalize`, then the whole server suite once (the fake-runner change touches every suite that approves or passes), the runner `verdict-head*` tests, shared tests and typecheck. Keep failures that GWP-474 already records (core CI red) apart from this card's results.

## Classic projects (R3 / AC6)

The gate covers them by definition, so no project is migrated. To list them for the card thread, someone with read access to the server database runs this query, read-only:

```sql
SELECT p.key AS project, wv.key AS workflow, wv.version, count(c.id) AS live_cards
  FROM cards c
  JOIN projects p ON p.id = c.project_id
  JOIN workflow_versions wv ON wv.id = c.workflow_version_id
 WHERE c.status NOT IN ('done', 'cancelled')          -- adjust to the live-card statuses
   AND COALESCE((wv.definition->>'leanTeam')::boolean, false) = false
   AND wv.key <> 'code-v6'
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(wv.definition->'stages') s,
                             jsonb_array_elements(s->'outcomes') o
                WHERE o->>'event' IN ('ReviewApproved', 'TestPassed'))
 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;
```

Add the projects whose new-card workflow is a classic variant (`ProjectDto.leanTeam === false` with a code-family workflow). Each row is "covered by the classic gate (GWP-360), not migrated". If nobody on the build or test side can reach the database, raise it as a question at that stage. Do not skip it.

## Risks

- **Runner version skew.** Until a workstation's runner has §5, its pre-reviewer's reports are refused with "update the runner". Reviewer and tester reports from GWP-359 runners already carry a head. Runners update themselves daily. Mention it in the release notes.
- **Fixture fallout.** §6 changes what every server suite sends. A test that asserted on a review or test report without a head, or that relied on `TestPassed.headSha` being absent, may need an expectation change. That is a fixture change, not product behaviour.
- **Classic cards with no worktree.** A runner never sends a verdict without a worktree (`boundVerdictHead` refuses it). So the server refusal adds no new dead end, only a clear reason.
- **Residual (out of scope, follow-up):** a lean card that the owner hand-moves to Finalize after its review lapsed (`head_sha` set, `reviewed_sha` null) still lands, because lean `landingCheck` is `verdictLapse`. This needs an owner action, not an agent verdict. Adding a lean "unbound" rule touches the conflict/merge-review path, where `reviewed_sha` follows a head move only through carries, so it needs its own analysis.
