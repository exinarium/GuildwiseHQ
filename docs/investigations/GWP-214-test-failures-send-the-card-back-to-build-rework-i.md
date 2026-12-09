# GWP-214: a failing test sends the card back to Build (rework); code-bugfix is retired

## Question

When a feature test fails in the Test stage of the code workflow, today the server opens a bug child card on the
internal `code-bugfix` workflow. The child shares the parent's branch and worktree, runs Build and Review, and then sends
the parent back to Test. The owner wants one path instead: the same card goes back to Build as rework (rework_round +1),
the failure evidence is in the rework note, and `code-bugfix` is retired. Old cards that ran on it must stay readable.
The post-merge bug cards (GWP-188) must not change.

## Findings (current code)

| Piece | Where | What it does today |
|---|---|---|
| Test `fail` outcome | `packages/shared/src/workflows/builtin/code-v6.ts:290-298` (v7 spreads v6; `code.ts` v1/v2 have the same) | `to: 'test'`, event `TestFailed`, `effect: 'spawn_bug_child'` |
| Dispatch | `apps/server/src/commands/shifts.ts:597-648` | Suite cards go to `suiteOutcomeEvents`; every other `TestFailed` goes to `testFailedEvents` |
| Failure logic | `apps/server/src/commands/testing.ts:41-127` | `e2e_spec` scope: `reworkOrEscalateEvents` (stays in Test, `TestReworkRequested`, `TESTER_*` caps). Product scope: dedupes on an open child, asks the CEO when an earlier child was cancelled (`cancelled_bug`), otherwise `bugCardEvents` |
| Bug child | `apps/server/src/commands/tester-loop.ts:29-92` | `spawnCardEvent(... workflowKey: 'code-bugfix', origin: 'test_failure', worktreeCardId: parent)` + `TestFailed{bugCardId}` |
| Projections | `projections/cards.ts:720` (`TestFailed`: parent `status='waiting'`), `:733` `ChildCardResolved`, `:739` `ParentCardRewaited`; `projections/testing.ts:62` (copies `original_builder_agent_id` to the child); `projections/track-record.ts:246` (`bugs: 1` for the builder) | |
| Child resolves | `shifts.ts:953-974` (`resume_parent` effect gives `ChildCardResolved`); `cards.ts:1093-1128` (a cancelled child puts the waiting parent back in Test) | |
| Child reopen | `cards.ts:956-1003` `parentOfReopenedBugChild` | |
| Tester loop question | `tester-loop.ts:133-237, 302-386` | Option `builder` = "Send to a builder (new bug card)" calls `bugCardEvents` |
| CEO `send-to-tester` | `ceo/actions6.ts:207-345` | Target is a bug child or its parent waiting in Test. Cancels open children, then `TestReworkRequested` |
| Guards for code-bugfix | `commands/convert.ts:59-61`, `commands/projects.ts:75-81`, `commands/project-workflows.ts:88,153`, `catalogue/project-workflows.ts:7`, `catalogue/subworkflow-lookup.ts:117`; web `pages/Projects.tsx:353,370`, `components/ConvertProjectDialog.tsx:24-28` | |
| Role bindings | `packages/shared/src/roles/builtin.ts:481-484` (builder v11), `:504-509` (reviewer v14) | `claimableStages` are descriptive only: the dispatcher claims by `stage.claimRole` (only `designer.ts`/`agent-draft.ts` read `claimableStages`) |
| Rework counters | `projections/cards.ts:664` (`ChangesRequested`: `rework_round + 1`), `:787` (`StageCompleted{rework}`); stop-loss `commands/stop-loss.ts` (`cardUsage.reviewRounds` = review handoffs with outcome `changes`; `limitReached(..., {reviewRound: true})`); CEO detector `ceo/detectors.ts:252` (`rework_round >= REPORTER.reworkRounds` = 3) | |
| Builder sees rework | `runner-gateway/brief.ts:173-199` `reviewCommentsOf` (the newest review `changes` handoff, or a person's send-back), rendered as "Review comments to address" when `reworkRound > 0` (`shared/src/prompt/shift-prompt.ts:600`) | |
| Evidence available | `TestEvidence` (`shared/src/cards/types.ts:181`): `commands` (repro), `summary`, `outputExcerpt` (the CLI caps it at 4000 chars, `apps/runner/src/aom/aom-cli.ts:2112`), `title`, `failureScope`; `shifts.start_sha` (the tested commit); `test_suite_results` rows of the shift (`suite`, `kind`, `status`, `passed/failed/skipped`, `failures` = up to 10 failing test names, `commit`) | |
| Workflow storage | `catalogue/boot.ts` registers built-ins as `workflow_versions` rows. Cards pin `workflow_version_id`. `loadWorkflowById` reads by id whatever the status, so the board and the card page work for any pinned row. `resolveWorkflow` and `GET /api/workflows` only see `status='active'`. `WorkflowVersionDeactivated` sets `superseded` ("cards pinned to it keep running on it"), used by `data-migrations/business-builtin.ts` | |

Today a bug child carries `bugDescription()` (`shared/src/testing/index.ts:238`): "Found while testing X", the tester's
note, the evidence summary, the commands and the output excerpt. The new rework note carries all of that, plus the tested
commit and the suite results of the shift (suite, status, counts, failing test names).

## Options

### A. How the transition changes

- **A1. Server-only.** Keep the workflow definitions and make `TestFailed` always rework in the server. Small, but the
  stored definition would still say `fail -> test (spawn_bug_child)`, so the workflow view, the builder, and the board's
  "Test (waiting on bug)" column (`cards/columns.ts:119`) would be wrong for new cards.
- **A2. New `code` v8 plus a server rule for every version (recommended).** v8 = v7 with the Test `fail` outcome changed to
  `to: 'build', rework: true` and no effect. New cards take v8 (the resolver picks the newest active `code`). The server
  sends every product `TestFailed` to the rework target. Cards pinned to v1-v7 and project variants still carry
  `spawn_bug_child`, but they get the same behaviour, so no path can create a child.

### B. Old code-bugfix cards and in-flight children

- **B1. Data migration that rewrites old cards to another workflow.** Their history then shows stages that never ran.
  It loses information, and nothing needs it.
- **B2. Read-only keep: deactivate the version (recommended).** Remove `code-bugfix` from `BUILTIN_WORKFLOWS`, so it is
  never registered again. Add a one-shot data migration that appends `WorkflowVersionDeactivated` for every active
  `workflow_versions` row with key `code-bugfix` or `definition->'extends'->>'key' = 'code-bugfix'` (the built-in and any
  organization variant). The row and its `workflow_stages` stay, so old cards (GWP-73, 131, 202, 203, 204) still load,
  render their stages and show their version. No picker, `resolveWorkflow` or `/api/workflows` sees it any more.
- **In-flight children at deploy** (other organizations may have one open). Converting them in a migration (cancel the
  child, move the parent) is risky: a live child shift writes into the shared worktree. Instead they **drain**: a pinned
  child finishes on its deactivated version. For that the server keeps two small, clearly labelled legacy pieces: the
  `resume_parent` handler in `shifts.ts`, and the "cancelled child puts the waiting parent back in Test" block in
  `cancelCardIn`. The projections `ChildCardResolved` and `ParentCardRewaited`, and the legacy `TestFailed` branch, stay
  for replay. Nothing can create a new child.

### C. Reopening old bug children

`parentOfReopenedBugChild` only exists to make the parent wait again. **Decision: a card pinned to a `code-bugfix`
lineage version cannot be reopened, by design.** `reopenCard` refuses it with
`409 retired_workflow: "<ref> ran on the retired code-bugfix workflow and shares <parent>'s branch: reopen <parent> instead"`.
`parentOfReopenedBugChild` and its call are deleted. Viewing old cards is not affected.

### D. Which counter

Product failures go through the rework round: `rework_round + 1` (CEO detector, same threshold), and the stop-loss
counts a test rework as a review round (same budget, same escalation). The `TESTER_REWORK_CAP` and
`TESTER_TOTAL_REWORK_CAP` caps stay for `e2e_spec` reworks only (the card stays in Test and goes back to the tester).
That loop is a different one, and the card says the E2E path is unchanged.

## Recommendation and design

A2 + B2 (drain) + C + D.

### 1. Shared (`packages/shared`)

1. **`workflows/builtin/code-v8.ts`** (new). It derives from v7 like v7 derives from v6:
   ```ts
   export const codeWorkflowV8 = WorkflowDefinitionSchema.parse({
     ...codeWorkflowV7,
     version: 8,
     stages: codeWorkflowV7.stages.map((s) =>
       s.id !== 'test' ? s : {
         ...s,
         outcomes: s.outcomes.map((o) => {
           if (o.id !== 'fail') return o;
           const { effect: _legacy, ...rest } = o;
           return { ...rest, label: 'Tests fail: back to Build', to: 'build', rework: true };
         }),
       }),
   });
   ```
   Doc comment: a failed test sends the card back to Build as rework (GWP-214). Register it in `builtin/index.ts`
   (export and `BUILTIN_WORKFLOWS`). Check that `validate.ts` accepts it: the `spawn_bug_child` same-stage rule no longer
   applies, and `rework` on a failure outcome is the normal shape.
2. **Retire code-bugfix.** Delete `builtin/code-bugfix.ts`. Remove it from `builtin/index.ts` (import, export,
   `BUILTIN_WORKFLOWS`) and from any re-export in `workflows/index.ts`. Add
   `export const RETIRED_BUILTIN_WORKFLOW_KEYS: readonly string[] = ['code-bugfix'];` (a key no organization may take).
   Keep `spawn_bug_child` and `resume_parent` in `OutcomeEffectSchema`: stored v1-v7 and code-bugfix definitions must
   still parse. Comment them as legacy (only pinned old versions carry them; the server never creates a child). Leave
   `validate.ts:303-311` and `cards/columns.ts:119` as they are: they only act on old definitions. Change the comment in
   `variant.ts:321` (drop code-bugfix).
3. **Roles (`roles/builtin.ts`).** builder v11 -> 12: drop the `code-bugfix.build` binding, and add a rework-from-Test
   paragraph to `BUILDER_INSTRUCTIONS` (text below). reviewer v14 -> 15: drop `code-bugfix.review`, and add one sentence:
   a handoff that says the failure is not caused by the card is judged on its evidence. tester v16 -> 17: rewrite step 5
   (line 114) and the first sentences of step 6 (no "bug card for the original builder"; the card goes back to the builder
   with your evidence and returns to Test after review). Keep the `--scope e2e-spec` text. Builder paragraph:
   > If the card came back from Test, "Review comments to address" holds the test failure: the suite, the failing tests,
   > the output, the tested commit and the repro commands. Reproduce it, fix the cause and add a regression unit test.
   > If the failure is not caused by this card (an environment problem, or the same test fails at the base commit), do
   > not change unrelated code: hand off with a note that says so and gives the evidence (for example the same failure at
   > `<base sha>`). The card goes through review and Test again, and the tester and the owner decide. Never open a card or
   > ask to block the card for it.
4. **Event `TestFailed`** (`events/card.ts:281`). Make `bugCardId` optional and add the optional fields
   `rework: z.literal(true)`, `toStage: Stage` and `reworkNote: z.string().max(TEST_REWORK_NOTE_MAX)`. Old events have
   `bugCardId` and no `rework`, so they replay exactly as before.
5. **`testing/index.ts`**: `export const TEST_FAIL_OUTPUT_MAX = 4000` (the runner's `aom test fail` uses it instead of the
   literal 4000, so the cap stays the same), `TEST_REWORK_NOTE_MAX = 12000`, and a pure function:
   ```ts
   export function testReworkNote(i: {
     ref: string; title: string; note: string; evidence: TestEvidence;
     testedSha: string | null;
     suites: Array<{ suite: string; kind: string | null; status: string; passed: number; failed: number; skipped: number; failures: string[] }>;
   }): string
   ```
   Output, in this order: `Test failed on <ref> at commit <sha12|unknown>: <title>`; `Tester notes:` + note;
   `Evidence:` summary (when it differs from the note, as `bugDescription` does); `Suites:` one line per suite of the
   shift that did not pass (`- <suite> (<kind>): <status>, <failed> failed / <passed> passed / <skipped> skipped`) and
   under it `  - <failing test name>` for each failure; `Repro commands:` `- <cmd>`; `Output (first 4000 characters):` +
   `outputExcerpt.slice(0, TEST_FAIL_OUTPUT_MAX)`. Cut the whole note at `TEST_REWORK_NOTE_MAX`. `bugDescription` stays
   (the suite cards still use it).

### 2. Server (`apps/server`)

1. **`commands/testing.ts` `testFailedEvents`.** Keep the `e2e_spec` branch unchanged. Replace everything after it (the
   open-child dedupe, the `cancelled_bug` question, `bugCardEvents`) with `testReworkEvents(ctx, tx, card, {...})`. Put
   that in `tester-loop.ts` or in a new `commands/test-rework.ts`; both callers use it:
   - target: `testReworkTarget(def, card.stage, outcome)`. That is `outcome.to` when the outcome has `rework` and goes to
     another stage that exists (v8). Otherwise `'build'` when the definition has a build stage (v1-v7 and their
     variants). Otherwise `null`, and the report is refused with "this workflow has no build stage to send the failure
     back to".
   - suites: `SELECT suite, kind, status, passed, failed, skipped, failures FROM test_suite_results WHERE shift_id=$1 AND status <> 'passed' ORDER BY created_at, event_seq`.
     Pass `shift.id` in from `shifts.ts`. The answer path has no shift, so it uses `[]`.
   - tested commit: `shift.start_sha ?? card.head_sha`.
   - events, in this order: `TestFailed{cardId, testerAgentId, evidence, summary: title, rework: true, toStage, reworkNote}`,
     then a `cardMessage(card, system, 'evidence', "Test failed: <ref> goes back to Build as rework round <n+1>. No bug card was created.\n\n<reworkNote>")`,
     then the stop-loss check exactly as `ChangesRequested` does it (`shifts.ts:562-594`): `cardUsage`, `stopLossBudget`,
     `limitReached(usage, budget, { reviewRound: true })`. When it fires, append `stopLossEvents(..., {...usage, reviewRounds: usage.reviewRounds + 1}, budget)`;
     otherwise append `affinityEvent` to the last build handoff's agent (or `original_builder_agent_id`). `affinityEvent` is
     already exported from `commands/question-flow.ts:41`.
2. **`commands/shifts.ts:645-647`**: pass `shift.id` and the resolved outcome. Mark the `resume_parent` block (`:953-974`)
   with a comment: legacy drain for children pinned to the retired code-bugfix version.
3. **`commands/stop-loss.ts` `cardUsage`**: count test reworks as review rounds:
   ```sql
   SELECT count(*)::int AS n FROM events
    WHERE stream_id = 'card-' || $1::text AND type = 'TestFailed' AND payload->>'rework' = 'true'
      AND created_at >= ${SINCE}
   ```
   `reviewRounds = changes + n`. Only events with `rework` count, so old bug-child failures do not suddenly use up budget.
4. **Projections.**
   - `projections/cards.ts` `TestFailed`: `if (p.rework) moveTo(tx, e, p.cardId, p.toStage, "rework_round = rework_round + 1, excluded_agent_ids = '{}', review_approvals = 0")`,
     otherwise the current `status='waiting'` (legacy replay).
   - `projections/testing.ts` `TestFailed`: run the `original_builder_agent_id` update only when `p.bugCardId` is set.
   - `track-record.ts`: no change (`bugs: 1` for the builder, as today).
5. **Dispatch triggers.** Add `'TestFailed'` to `TRIGGER_TYPES` in `dispatcher/dispatcher.ts`. Before, the
   `CardCreated` in the same append triggered dispatch. Also add it to `HUMAN_ENTRY_EVENTS` in `commands/subworkflows.ts`,
   next to `ChangesRequested` (a variant may put a person's step or a sub-workflow at the rework target).
6. **`commands/tester-loop.ts`.** Delete `bugCardEvents` and `latestFailureChild`. In `testerLoopQuestionEvents`, drop
   the `cancelled_bug` reason and the "a bug card was cancelled earlier" suffix, and relabel the option
   `TESTER_LOOP_OPTIONS.builder` (keep the id) to "Send back to the builder (rework)" with the description "The product is
   wrong: the card goes back to Build with the failure as its rework note". In `testerLoopAnswered`, the `builder` choice
   appends `testReworkEvents(...)` with the stored evidence and note. A question that is still open at deploy then also
   does a rework. In `reworkOrEscalateEvents`, drop the `latestFailureChild`/`cancelledRef` lookup. Update the header
   comment.
7. **`commands/cards.ts`.** `reopenCard`: refuse cards whose pinned workflow has the `code-bugfix` lineage
   (`lineageKey(wf.definition) === 'code-bugfix'`), see C. Delete `parentOfReopenedBugChild` and its call. Keep the
   resume block of `cancelCardIn` (`:1093-1128`) with a "legacy drain" comment.
8. **`ceo/actions6.ts` `send-to-tester`.** Also accept a card in **Build**, `queued`, with no claim, whose newest move was
   a `TestFailed` rework: no `ReviewRequested` after the newest `TestFailed` with `rework`. In that case only
   `TestReworkRequested` is appended (its projection moves the card to Test). Keep the legacy path (parent waiting in
   Test, cancel open children) unchanged.
9. **Remove the code-bugfix guards**: `convert.ts:59-60` (keep the `feed` check), `projects.ts:75-81`,
   `project-workflows.ts:88,153` (comments; the logic stays for research and feed), `catalogue/project-workflows.ts:7`
   (`['feed', 'research']`, comment updated), `catalogue/subworkflow-lookup.ts:117` (drop the filter). The guards are no
   longer needed because the deactivated row is invisible to `resolveWorkflow` (`status='active'`), so `code-bugfix` now
   gives `unknown_workflow`.
10. **`commands/designer.ts:287`**: refuse `RETIRED_BUILTIN_WORKFLOW_KEYS` as a draft key too, the same way as a built-in
    key, so nobody can reuse the key.
11. **Data migration `data-migrations/code-bugfix-retired.ts`** (`code-bugfix-retired-2026-12`, its own advisory lock id).
    Follow `business-builtin.ts`: recorded in `data_migrations`, idempotent, skipped with `AOM_DATA_MIGRATIONS=false`.
    Register it in `data-migrations/index.ts`. For each `workflow_versions` row with `status='active'` and
    (`key='code-bugfix'` or `definition->'extends'->>'key'='code-bugfix'`), append `WorkflowVersionDeactivated{reason: 'code-bugfix is retired (GWP-214): test failures rework the card; pinned cards keep this version'}`
    to `streamId.workflow(org_id, key)`. Use `orgScope` for organization rows and the system scope for the built-in row
    (as `boot.ts` does). It is all events, so a rebuild reproduces it.
12. **`ceo/detectors.ts:275`**: the detail says "Sent back to Build N times (review, test or approval)".
13. **`post-merge-bugs.ts:36`**: comment only ("the code workflow entered at Build, so the fix goes through Finalize and
    merges"). No code change (GWP-188).

### 3. Brief: the rework note reaches the builder

`runner-gateway/brief.ts`: add `lastTestRework(db, cardId)`. It reads
`SELECT payload, created_at FROM events WHERE stream_id=$1 AND type='TestFailed' AND payload->>'rework'='true' ORDER BY seq DESC LIMIT 1`
plus the tester's name. `reviewCommentsOf` takes it as a third candidate and returns the newest of: the review `changes`
handoff, the person's send-back, and the test rework. The test rework is shown as
`{ reviewerName: '<tester name> (Test: tests failed)', reasons: ['test_failed'], criteriaMissed: [], comments: payload.reworkNote, at }`.
No protocol change (same shape). The runner already prints it under "Review comments to address" because `reworkRound > 0`.

### 4. Web (`apps/web`)

Remove `NOT_A_PROJECT_WORKFLOW` (`pages/Projects.tsx:353,370`) and the `code-bugfix` check in
`components/ConvertProjectDialog.tsx:24-28` (keep `feed`). The API no longer returns the key. `api/queries/project-workflows.ts`
needs no change. The board's "waiting on" link and badge for open `test_failure` children (`queries/cards.ts:626`,
`queries/testing.ts:31`) stay: they only show legacy children that are draining.

### 5. Docs

- `docs/ARCHITECTURE.md`: line 77 (builtin list: code v1-v8, no code-bugfix); line 712 `TestFailed` row (new payload,
  rework to Build, legacy `bugCardId` events wait); lines 714 and 733 rows marked legacy; line 974 code-bugfix section
  becomes "retired (GWP-214), kept deactivated so pinned cards render; cannot be reopened"; add a code v8 line; lines 1059
  and 1085 role bindings; line 2212 rule 4 rewritten (test failure -> rework to Build with evidence -> pre-review/review
  -> Test, counts as a review round; the post-merge cards are separate); line 683 drop the code-bugfix aside.
- `docs/RUNNER.md` tester sections, `docs/USER-GUIDE.md` and `docs/guide/guide.html`: bug-card wording for feature tests
  becomes the rework path. The suite and regression bug cards and the post-merge cards stay as they are.
- `docs/design/workflow-builder.md` section 4 (line 227 bullet and any bug-child mention): bug children are retired;
  `spawn_bug_child`/`resume_parent` are legacy effects on old versions only.
- `docs/PLAN.md:45`: a short note that code-bugfix was retired by GWP-214. `docs/design/architect-and-workflows.md`,
  `restructure.md`, `phases.md`, `manual-qa.md`, `SPEC.md`: fix only lines that describe the current behaviour; leave
  history. `docs/investigations/GWP-188-*` stays as it is.

### 6. Tests (builder; unit only)

Rewrite or remove:
- `apps/server/test/bug-child-reopen.test.ts`: becomes "reopen of a code-bugfix card is refused; the card page and board
  load it" (insert a fixture card pinned to a deactivated code-bugfix row).
- `bug-loop.test.ts`, `tester-loop.test.ts`, `ceo-send-to-tester.test.ts`, `ceo-bug-flagged.test.ts`,
  `phase-completion.test.ts`, `regression-loop.test.ts`: change the bug-child expectations to rework.
- `variant-any-base.test.ts:192-230`, `projects.test.ts:73`, `subworkflows.test.ts:852`, `boot.test.ts:23`,
  `isolation.test.ts:180`, `project-workflows.test.ts:119`: these assume code-bugfix exists.
- Shared: `workflows.test.ts:60,85,323`, `variant.test.ts`, `wp3-architect.test.ts:90`, `workflow-builder.test.ts`.
- Web: `project-ranking.test.tsx:267`, `workflow-variant-lib.test.ts:117`.

Add:
- TestFailed on a v8 card in Test: the card is at `build`/`queued`, `rework_round` +1, the card count is unchanged, the
  `TestFailed` payload and the builder brief's `reviewComments[0].comments` contain the tester notes, the suite with its
  failing test names, the tested commit, the repro command and the output. A 5000-character excerpt is cut at 4000.
- The same on a card pinned to v7 (legacy `spawn_bug_child` outcome) goes to `build` too, with no child.
- After the rework handoff: `ReviewRequested` to pre_review -> review -> ... -> test again (existing helpers).
- A handoff that says "not caused by this card" with no new commit: accepted, goes to pre-review, no card, no block.
- Mixed counter: a review `changes` plus a test rework make `cardUsage.reviewRounds` 2. When the budget is reached, a
  test failure raises the stop-loss item and no affinity event, exactly as a review rejection does. The CEO detector
  fires at `rework_round` 3 from test reworks alone.
- `e2e_spec` scope: unchanged (stays in Test, `TESTER_*` caps).
- The tester-loop answer `builder` reworks to Build and creates no card.
- `testReworkNote` pure tests (shared). `code-v8` is in `BUILTIN_WORKFLOWS`, its test `fail` goes to build with
  `rework`; `code-bugfix` is in no builtin list and in no role binding; builder v12, reviewer v15 and tester v17 have
  no `spawn_bug_child`/bug-card wording.
- Data migration: it deactivates the built-in and variant rows, a second run is a no-op, and a pinned card still loads.
  Convert, project create and `/api/workflows` give `unknown_workflow` or leave the key out; the designer refuses the key.
- Post-merge bug tests (`post-merge-bugs*.test.ts`) pass unchanged.

The builder runs the shared, server and web unit suites. E2E suites are left for the tester.

## E2E (recorded for the tester)

`e2e/tests/test-loop.spec.ts`: the test "AC bug loop" (around line 221) asserts the bug-child path (TST-3 as the child,
the waiting badge, `waiting-on-link-TST-3`, the "Test (waiting on bug)" column). It becomes: the tester's failure sends
TST-2 back to Build with the evidence in its thread and rework note, no new card exists, and after the builder's fix it
passes review and Test. No bug child is created, so the refs after it shift down by one (the full-suite card and its bug
are TST-3/TST-4, not TST-4/TST-5): update the scenario comment around line 168 and the later tests that name refs
(around lines 307-318). Line 372 checks the "Test (waiting on bug)" column, which v8 boards no longer have.

## Risks

- **Replay**: `TestFailed` keeps its type, and the new fields are optional with the old meaning when they are missing.
  Test the projection with an old payload (with `bugCardId`, no `rework`).
- **In-flight children at deploy**: they drain on the kept `resume_parent` and cancel paths. A backlog follow-up removes
  those two pieces once no open `code-bugfix` card is left.
- **Project variants of code on v6/v7** keep `spawn_bug_child` in their stored definition. The server rule makes them
  rework anyway. Rebasing the variant onto v8 updates the definition.
- **Stop-loss behaviour change**: test failures now use the review-round budget. That is intended (requirement 5).
  Cards in flight only count test reworks made after the deploy.
- **Size**: shared, server and web, with about 15 test files rewritten. Already recorded as large.

## Acceptance criteria mapping

| Criterion | Design |
|---|---|
| Same card to Build, rework_round +1, no new card | Server 1, 4 (projection), code v8 (Shared 1), the server rule for old versions |
| Rework note: suite, tests, capped output, commit, repro, notes | Shared 5 `testReworkNote`, Server 1 (suites, sha), Brief 3 |
| After the fix, Review then Test | The normal v8 path from Build (`ReviewRequested` -> pre_review -> review -> ... -> test_deploy -> test) |
| "Not caused by the card" handoff goes on, no block or card | Builder instructions (Shared 3); no new server logic; a test |
| Same limit and alert as a review rejection | Server 1 (stop-loss check), 3 (`cardUsage`), 4 (`rework_round`), 12 |
| code-bugfix not offered, bound or created | Shared 2-3, Server 6, 9-11, Web 4 |
| Old cards open with history and version | B2: deactivated row kept, `loadWorkflowById` by id; reopen refused by design (C) |
| Post-merge bug cards unchanged | Only the comment in `post-merge-bugs.ts` changes |
| Unit tests | Section 6 |
| Docs | Section 5 |
