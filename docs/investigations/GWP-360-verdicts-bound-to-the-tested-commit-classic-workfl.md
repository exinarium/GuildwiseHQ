# GWP-360: Verdicts bound to the tested commit on classic workflows

## Question

GWP-318 bound review and test verdicts to the commit they were given for, but only for the lean team workflow (`code` v6, and v7/v8, which spread v6 and so inherit `leanTeam: true`). On a classic card a review or test verdict given at an older commit still lets the card finalize and merge. The card offers two routes:

- (a) head tracking and the verdict gate for classic workflows, or
- (b) moving every classic project and card to lean and closing classic to new selection.

Which route, and how is it built?

**Decision: route (a), head tracking and the verdict gate for classic workflows.** The reasons are in "Comparison of the routes" below.

## Findings

### Which workflows are "classic"

| Workflow | Lean | Review/test verdicts | In scope |
|---|---|---|---|
| `code` v1, v2 (`builtin/code.ts`), v3, v4, v5 | no | yes (`ReviewApproved`, `TestPassed`) | **yes** |
| `code` v6, v7, v8 | yes | yes | no (already gated; must not change) |
| Project variants (`workflows/variant.ts`) | inherits `leanTeam` from its base (`structuredClone(base)`) | inherits from its base | **yes, when the base is `code` v1 to v5** |
| `research`, `feed`, business workflows | no | none (no review/test stage) | no: no verdict to bind |
| Custom workflows (`workflows/custom.ts`) | no | none: they may only use `StageCompleted`/`CardSpecified` | no: no verdict to bind |
| `code-bugfix` (retired) | no | n/a | no: deactivated, no live cards expected |

So the card's "v5 and earlier" is right for the built-ins. There is one more group: **project variants whose base is `code` v1 to v5**. A variant like that is the newest active version of its own key, so new cards still start on a classic flow.

For the `code` key itself, no classic version can be selected any more: `resolveWorkflow` gives every new card the newest active version (v8). Classic cards on `code` are only the cards pinned in flight to v1 to v5. The two classic in-flight moves (`reviewApprovedPlan`, `finalizeNext`) use `resolveWorkflow(..., { classic: true })`, so they never carry a card into lean.

Test fixture: `createTestApp` registers no `code` v6+ unless `lean: true` (`apps/server/test/helpers/app.ts:93`). Most server suites therefore run on **classic v5** today.

### What the gate already does, and why it is a no-op for classic

- `verdictLapse(card)` (`commands/verdict-binding.ts:96`) returns null when `head_sha` is null.
- `head_sha` is first set by `ReviewRequested` (`projections/cards.ts:643`, `head_sha = COALESCE(p.headSha, head_sha)`), and only the lean build handoff sends `headSha` (`shifts.ts:483`, `leanHandoff`). After that, `CardHeadObserved` moves it at each shift start (`leanHeadEvents`, `shifts.ts:1351`), but `leanHeadEvents` returns `[]` while `head_sha` is null (line 1361).
- Classic cards therefore never get a `head_sha`. `verdictLapse`, `verdictHeadProblem` and `reviewShaProblem` all skip them, and `queueExecute` (`finalize.ts:265`) sends no `expectedSha`, because that needs `head_sha && build_evidence`.

Several parts already work for classic cards:

- `reviewed_sha` and `tested_sha` are written for classic cards. `ReviewApproved.sha` and `TestPassed.sha` come from `verdictSha` = the shift's `start_sha`, which `ShiftStarted.worktree.headSha` sets for every card (`projections/shifts.ts:75`).
- The runner already sends `verdictDiffs` at every shift start for any card that has a `reviewed_sha` or `tested_sha`. `runner-gateway/brief.ts:935` puts `verdictDiffFrom` on every card brief, and `supervisor.ts:2175` computes the diffs. Classic cards get the changed paths today; the server ignores them.
- The runner attaches `headSha` to every outcome report (`supervisor.ts:6823`).
- The projectors `CardHeadObserved`, `EvidenceLapsed` and `TestPassLapsed` (`projections/code-v6.ts`) are registered by event type, so they run for any card. The stage ids they use (`build`, `test`, `docs`, `finalize`) exist in every classic version. `testRetryStage` falls back to `test` when there is no `test_deploy`.

### The trap: classic rebases after the review

Classic `code` has `rebaseBefore: true` on **Test** (`code.ts:115`) and on **Finalize** (`code.ts:151`). Lean turned both off on purpose: `code-v6.ts:302` says "The reviewed commit is the tested commit: no rebase here", and finalize is at line 351. Lean rebases only at landing, inside `finalize.execute` (`runner/src/git/completion.ts`), after the `expectedSha` check.

The runner's changed-path list is a plain two-dot `git diff --name-only from to` (`runner/src/git/approval-diff.ts`). After a rebase onto a base that moved, that list contains every code file the base gained. If classic simply gets lean's head tracking, **every classic card whose base moved between Review and Test would lapse its review and go back to Build**: in a busy project, an endless loop.

Route (a) must therefore also stop the rebase before a post-review shift on a classic card that has a review verdict. This is exactly the lean rule. The landing still rebases at `finalize.execute`, so what merges is still current with the base.

## Comparison of the routes

| | (a) Head tracking and gate for classic | (b) Migrate classic to lean |
|---|---|---|
| Reuses lean carry/lapse rules | yes, the same functions (`reviewCarry`, `testCarry`, `testerCommitCarry`, `verdictLapse`, `verdictLapsedEvents`) | yes |
| Data migration | none: event-driven and additive, so nothing to back up or reverse | needed: every classic card's `workflow_version_id` changes. It must be backed up or reversible and must keep in-flight shifts |
| In-flight cards | keep their workflow and stage. Each card's first post-ship shift records the head and carries or lapses its verdicts by the lean rules | must move mid-flight into lean semantics: `test` there is `envStrict` with a project environment after a `test_deploy` the card never went through, plus `owner_approval` and `pre_review` fields that were never decided, and the design gate flags. Each needs its own handling |
| Project variants on a classic base | gated as they are | must be rebased onto v8 (`rebaseVariant` makes a **draft** that needs the owner, and insertions may not place) |
| Still needs "first head" bootstrapping | yes | **yes, too**: migrated cards also have `head_sha` NULL, so (b) needs (a)'s bootstrap anyway |
| Change to how owners work | small: no rebase before Test or Finalize after the review (as lean) | large: planning, design for every card, pre-review, owner approval and test deploy, imposed on projects that chose a classic variant |
| Tests | new classic gate tests. The existing v5 suites keep running | the "classic cannot be selected" rule conflicts with `createTestApp`'s v5 default, so many suites would have to be ported or carry a test-only exemption |
| Web | none | selection changes in CardFormFields, CardNew, MoveToSheet and `lib/projectWorkflow` |
| Risk before the 2.0 release | moderate, confined to the server | high |

**Recommendation: (a).** Route (b) needs the same head bootstrapping as (a) and adds a risky migration across stage semantics that no in-flight card was built for. Route (a) closes the gap with lean's own rules, keeps every in-flight card on its version, and leaves lean code paths untouched, because every new branch is guarded by "not lean".

## Design (route a)

### 0. Which cards get the classic gate

`packages/shared/src/workflows/legacy.ts`: add

```ts
const VERDICT_EVENTS = new Set(['ReviewApproved', 'TestPassed']);
/** A workflow whose cards get review or test verdicts (code-family, including variants of it). */
export const hasVerdictStages = (def: Pick<WorkflowDefinition, 'stages'>): boolean =>
  def.stages.some((s) => s.outcomes.some((o) => VERDICT_EVENTS.has(o.event)));
/** Classic verdict binding (GWP-360): a workflow with verdicts that is not the lean team flow. */
export const isClassicVerdictWorkflow = (def: Pick<WorkflowDefinition, 'key' | 'leanTeam' | 'stages'>): boolean =>
  !isLeanTeamWorkflow(def) && hasVerdictStages(def);
```

Export both from the shared workflows index. Every new behaviour below is behind `isClassicVerdictWorkflow(def)`, which is false for every lean definition, so lean behaviour does not change. Research, feed, business and custom workflows have no verdict stages and are not touched.

The server checks this through the card's pinned `workflow_version_id` (`loadWorkflowById`, which is cached). A small helper in `verdict-binding.ts` keeps the call sites short:

```ts
export async function classicBound(db: Queryable, card: Row): Promise<boolean> {
  const wf = await loadWorkflowById(db, card.workflow_version_id);
  return !!wf && isClassicVerdictWorkflow(wf.definition);
}
```

### 1. Record the head at every shift start (`commands/shifts.ts`)

In `applyShiftStarted`, pass a `classic` flag into `leanHeadEvents`; it is computed from the card's workflow (load it with `loadWorkflowById`). In `leanHeadEvents`, change the early return:

```ts
const known = card.head_sha as string | null;
if (known === wt.headSha) return [];
if (!known && !classic) return [];          // lean: unchanged
```

For a classic card whose `known` is null (the **first observation**), the rest of the function runs as it is:

- `reviewCarry` and `testCarry`/`testerCommitCarry` are computed from `reviewed_sha`/`tested_sha` against `wt.headSha`, using the `verdictDiffs` the runner already sends. The diff rules fail closed: no diff, an error, a truncated list or a from/to mismatch all lapse.
- The `CardHeadObserved` payload has `from: known`. With `known` null, leave `from` out (the schema field is optional). The projector already handles `from` null: the build-evidence carry is false (classic has no evidence), and `reviewed_sha`/`tested_sha` are re-pinned only when `review.kept`/`test.kept` is set and the old sha matches `review.from`/`test.from`.
- The post-review branch (`POST_REVIEW_STAGES` = test, docs, finalize) sends a lapsed review to Build and a lapsed test pass back to Test, through `verdictLapsedEvents` (thread message included), and releases the claim.
- The `REVIEW_STAGES && card.build_evidence` branch never fires for classic (no evidence), so a classic review shift that finds a new head records `observed('bugfix')`, and the reviewer reads the new head (`verdictSha` = `start_sha`).

Because `known` is null, the messages that print `known.slice(...)` must not run with null: only the evidence branch uses it, and that branch cannot be reached for classic. Add a guard or a non-null assertion with a comment.

Once `head_sha` is set, the existing checks apply to classic cards with no further change:

- `verdictHeadProblem`: refuses a review verdict when the head moved during the review, and refuses a test pass whose review is for another commit.
- `verdictLapse` in the docs/finalize report check (`shifts.ts:374`), `requestFinalize`, `baFinalizeEvents` and `resolveRequirementGapIn`.

### 2. No rebase before a post-review shift on a classic card (`dispatcher/claim.ts:332`)

```ts
rebase: (stage?.rebaseBefore ?? false) &&
  !(wf && isClassicVerdictWorkflow(wf.definition) && card.reviewed_sha && POST_REVIEW_STAGES.has(card.stage)),
```

`POST_REVIEW_STAGES` is `{test, docs, finalize}`. Export it from `shifts.ts`, or better move it to `verdict-binding.ts`. Without this change, the classic Test/Finalize rebase turns a base move into a code move and lapses the review (see "The trap" above). The landing rebase in `finalize.execute` stays. A conflict there takes the existing classic conflict route.

### 3. Bind the landing (`commands/finalize.ts`, `commands/ba-finalize.ts`)

Add one function in `verdict-binding.ts`, used by every landing gate:

```ts
export type LandingCheck =
  | { kind: 'ok'; expectedSha?: string }
  | { kind: 'lapsed'; lapse: VerdictLapse; reason?: string };

/** Lean: verdictLapse as today. Classic: the same, plus fail closed when the verdict has no commit. */
export function landingCheck(card: Row, classic: boolean): LandingCheck
```

Rules:

1. Not classic: `verdictLapse(card)`. Lapsed gives `lapsed`, otherwise `ok` with no `expectedSha` (queueExecute keeps its lean rule). **This is the unchanged lean path.**
2. Classic, `head_sha` set: `verdictLapse(card)`. Lapsed gives `lapsed`. Then, if `reviewed_sha` is null, the review is unbound: `lapsed` with `{verdict:'review', boundSha: head, actualSha: head}` and reason "the review recorded no commit". Otherwise `ok` with `expectedSha = head_sha`.
3. Classic, `head_sha` null: the card has had no shift since this shipped, for example a card queued in Finalize when the manager clicks Finalize, or a BA shift that started before the deploy.
   - If `reviewed_sha` is null: `lapsed` (review, unbound), the same as rule 2.
   - If `tested_sha` is set and differs from `reviewed_sha`: `lapsed` (review, bound `reviewed_sha`, actual `tested_sha`). The code moved between the review and the test, for example the old classic pre-test rebase.
   - Otherwise: `ok` with `expectedSha = reviewed_sha`. The runner lands only that exact commit. Any other tip comes back as `headMoved`, and the existing `applyFinalizeResult` branch (`finalize.ts:1052`) sends the card to Build with a thread message. Nothing unbound is ever landed, and a card without a BA is never stuck.

For the unbound case, `verdictLapsedEvents` needs the reason passed in `cause.reason`. `EvidenceLapsed.expectedSha` must be a sha: use the head, or for rule 3 use `reviewed_sha ?? tested_sha`. If both are null, refuse with an error instead of emitting the event. In that case: for the manager, return `gate: 'verdict_unbound'` with a thread message and leave the card where it is; for the BA, return an error message ("the review of X recorded no commit: ask the manager to send it back to Review"). This is the only true dead end, and it only happens for hand-moved cards with no verdict history.

Call sites:

- `requestFinalize` (`finalize.ts:599`): replace `verdictLapse(card)` with `landingCheck(card, await classicBound(tx, card))`. `lapsed` takes the existing `verdict_lapsed` path. `ok.expectedSha` is passed to `finalizeTail`, then to `queueExecute(tx, card, action, { expectedSha })`. `finalizeTail` currently calls `queueExecute(tx, {...}, action)` with no opts (line 542), so add an optional `expectedSha` parameter. Extend the `FinalizeOutcome.gate` union with `'verdict_unbound'` only if that refusal is kept.
- `resolveRequirementGapIn` (`finalize.ts:816`): the same.
- `resolveLargeMergeIn` (`finalize.ts:682`): passes `opts.expectedSha` today. When it is absent and the card is classic, use `landingCheck`'s `expectedSha`. The desk approval waits, so re-check at resolve time.
- `baFinalizeEvents` (`ba-finalize.ts:130`): the same `landingCheck`. Carry `expectedSha` through to wherever the BA path calls `finalizeTail`/`queueExecute`.

`ownerApprovalLapse` stays as it is: it is lean only.

### 4. Docs

- `docs/USER-GUIDE.md`: in 4.26, or a short new note next to it, say that classic `code` cards (v1 to v5 and variants on them) now bind review and test verdicts to the commit, with the same carry rules as lean, and that classic Test and Finalize no longer rebase after the review (the merge still rebases).
- `docs/ARCHITECTURE.md` section 35: one paragraph on `isClassicVerdictWorkflow`, the first observation in `leanHeadEvents`, the suppressed post-review rebase and `landingCheck`.
- Update the comment in `verdict-binding.ts:98` ("classic workflows track no head") and the `leanHeadEvents` doc comment ("cards of the older workflows are never touched").

### Data model and API

- No schema migration: `cards.head_sha`, `reviewed_sha`, `tested_sha` and `tested_head_sha` already exist.
- No new event types. `CardHeadObserved` with `from` left out is already valid.
- API: only, if kept, `FinalizeOutcome.gate` gains `'verdict_unbound'`. No web change: the web shows `gate` the same way as `verdict_lapsed`, so check the finalize button's handling.

## Acceptance criteria to design

| AC | Where it is met |
|---|---|
| The route and its reason are recorded on the card | card thread note (this shift) and this report |
| Classic: a code change after the approval makes finalize refuse with a lapsed result, send the card to Build and post a thread message | §1 (the shift start lapses it before the Finalize shift runs) and §3 (`requestFinalize`/`baFinalizeEvents` use `landingCheck`, which gives `verdict_lapsed`, `EvidenceLapsed` and the thread message) |
| Classic: a non-code head move keeps the approval | §1: `reviewCarry` with docs/test-only paths gives `kept`, `reviewed_sha` is re-pinned to the new head, and the "Review verdict kept" message is posted |
| A test pass at an older commit is lapsed by a code move, and finalize refuses it | §1: `testCarry` gives a lapse, then `TestPassLapsed` sends the card back to Test (classic has no `test_deploy`). §3: `verdictLapse` reports `test` |
| Route (b) AC | not applicable |
| Route (a): classic reports the head at shift start, the gate runs, with gate tests per classic version still selectable | §1 and §3. Tests: see the test plan below |
| Existing lean gate tests still pass | lean paths unchanged (`!classic` early return, and `landingCheck` rule 1 = `verdictLapse`) |
| Server unit, DB-backed suites and typecheck | the builder runs them |

## Test plan for the builder

**Unit tests** (`apps/server/test/verdict-binding.test.ts`; shared tests for `legacy.ts`):

- `isClassicVerdictWorkflow`: true for `code` v1 to v5 and for a variant materialised on v5; false for v6 to v8, research, feed and a business workflow.
- `landingCheck`: each rule in §3. Rule 1 must give identical results to `verdictLapse` on the existing lean fixtures.

**DB-backed gate tests**: a new suite, for example `apps/server/test/verdict-binding-classic.test.ts`, on `createTestApp()` without `lean` (classic v5, the version still selectable through variants). Model it on `code-v6.test.ts:463-528` (`p.runAt(..., headSha)`, and `UPDATE cards SET head_sha` for direct setups).

1. Review approved at A, Test passed at A, then a Finalize shift starts at B with a `verdictDiffs` entry that has code paths. Expect: `EvidenceLapsed` (review, A→B), stage `build`, a thread message, no `finalize.execute`. Also the same through `POST /api/cards/:id/finalize` after `head_sha` moved: `gate: 'verdict_lapsed'`.
2. Approved at A, docs-only move to B. Expect: `reviewed_sha = B`, "Review verdict kept", finalize queues `finalize.execute` with `expectedSha = B`.
3. Test pass at A, then a code move to B (and a test-only move). Expect: `TestPassLapsed` to `test`, and finalize refuses.
4. No recorded head:
   - (i) `reviewed_sha` null: refused, to Build, nothing queued.
   - (ii) `reviewed_sha` A and `tested_sha` A': refused (review lapsed).
   - (iii) A = A: queued with `expectedSha = A`. A runner result `headMoved` then sends the card to Build.
5. The first observation on an in-flight card (head null, reviewed A) at a Test shift start at A: `head_sha = A`, verdicts kept, no message noise.
6. A classic card in Test/Docs/Finalize with `reviewed_sha` gets `prepare.rebase: false`. Build and Review still rebase where the definition says so.
7. An in-flight card pinned to an older classic version (for example v3 in Finalize, created by pinning `workflow_version_id`): case 1 passes the same way.

**Regression**: re-run `code-v6`, `code-v6-more`, `code-v6-deploy`, `owner-approval-switches-lean`, `verdict-binding`, `finalize`, `ba-finalize`, and the classic suites that drive a card through Test or Finalize (they may now get `expectedSha` on `finalize.execute`, and the fake runner must echo it). Then server unit and typecheck. No web or E2E change.

## Risks

- **One-time lapses for in-flight classic cards.** A card reviewed at A and then rebased before Test, before this shipped, lapses at its next post-review shift, because the rebase brought in base code. This is correct under the lean rules (the reviewed commit is not what merges), but it costs a Build and Review round. Cards reviewed before GWP-318 recorded `reviewed_sha` also fail closed to Build. **Mention this in the release notes.**
- **Hand-moved classic cards with no verdict** are refused at the landing gate (`verdict_unbound` / BA error). The owner moves them back to Review.
- **A variant stage inserted after Review with `rebaseBefore`** still rebases, and the review lapses at Finalize. This fails closed, which is acceptable, but note it in the docs.
- **The fake runner in the server tests** may need to answer `finalize.execute` with an `expectedSha`. Classic suites that assert on the payload shape may need a small expectation change. That is not product behaviour.
- **Classic Test no longer tests on top of the newest base.** This matches lean; the landing still rebases.

## Assumptions about unlanded dependencies (GWP-359)

1. GWP-359 changes only the `headSha` the runner attaches to **verdict reports** (to the fetched origin card branch tip, or none when the fetch fails). It does not change `shift.started.worktree.headSha` or the `verdictDiffs` computed at shift start, which this design uses for head recording and carries. If GWP-359 also moves the shift-start head to the origin tip, nothing here changes: the recorded head just follows it.
2. When the runner reports a verdict without `headSha`, the server's `verdictHeadProblem` keeps today's tolerance ("older runner"), unless GWP-359 makes it fail closed. This design does not depend on that either way; the landing gate (`landingCheck` plus `expectedSha`) fails closed by itself.
3. GWP-359 does not change `finalize.execute`'s `expectedSha` check (`runner/src/git/completion.ts:198`) or its `headMoved` result. §3 depends on it to refuse a tip other than the bound commit.
4. GWP-359 keeps sending `verdictDiffFrom`/`verdictDiffs` for every card that has a `reviewed_sha` or `tested_sha`, not only lean cards (`runner-gateway/brief.ts:935`). If it scopes them to lean, classic carries fail closed (every move lapses), and the brief must keep sending them for classic.
