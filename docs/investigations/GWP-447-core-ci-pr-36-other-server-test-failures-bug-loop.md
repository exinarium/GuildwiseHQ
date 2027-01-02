# GWP-447: other server test failures on PR #36 (bug-loop, architect, handoff-checks-units, rebase-conflict, full-suite)

## Question

Core CI 'Server tests (Postgres 18)' on the development->main PR #36 (head `caa335e61`, 2026-12-21) fails in five test
files besides the Desk passkey tests (GWP-446). For each one: which merge on development broke it, was the change
intended, and what is the fix (code if the change was not intended; the test if it is out of date with an intended
change).

## Method and limits

- Read the five test files, the server code each one goes through, and the diffs of the merges between 2026-12-18 and
  `caa335e61` (`git log --first-parent`).
- For each failing assertion, found the merge whose diff changes the value it checks, and the first first-parent merge
  that contains that change.
- **Not run in this shift.** The test Postgres (127.0.0.1:5433) is refused from the design sandbox (ECONNREFUSED, also
  under `aom-env`), and `aom devops` is not available to this team. The causes below come from reading the code. Each
  is a direct value change on the asserted line, not a guess. The builder must still confirm each one by running the
  test on the merge's first parent and on the merge (test plan step 3), and record both results on the card.

## Findings

Two merges cause all five failures. Neither one updated these older tests:

| # | Test (file:line) | Symptom | Merge (card) | Intended? | Fix |
|---|---|---|---|---|---|
| 1 | `bug-loop.test.ts:47` | `expected false to be true` on `tstart.prepare.rebase` | `b90f6e777` (GWP-360) | yes | test |
| 2 | `architect.test.ts:447` | times out waiting for `finalize.execute` | `b90f6e777` (GWP-360) | **no** | **code** |
| 3 | `handoff-checks-units.test.ts:176` and `:234` | `regressionUnits` undefined; no 'did not run' note | `2a5f94709` (GWP-384) | yes | test |
| 4 | `rebase-conflict.test.ts:45` | `expected false to be true` on `start.prepare.rebase` | `b90f6e777` (GWP-360) | yes | test |
| 5 | `full-suite.test.ts:347-351` | `targetMismatch.testedCommit` is `abc1234`, the test expects `abc123` | `b90f6e777` (GWP-360) | yes | test |

None of the suspects in the planning note (`ebfe1020a`, `54d715f74`, `f308e3b6b`, `1d0c12cd7`, `7717bfa4b`) changes a
value these assertions check. `ebfe1020a` (GWP-411, merged in `d47491101`) added the rebase-conflict tests. Those tests
were green on that branch, and GWP-360 then landed an hour later.

### Merge A: `b90f6e777` — GWP-360 "Verdicts bound to the tested commit (classic workflows v5 and earlier)", 2026-12-20 14:23

This is the first first-parent merge that contains `12d4677b6` ("Bind review and test verdicts to the commit on
classic workflows"). It made three changes that matter here:

1. **No rebase after the review on classic cards** (`apps/server/src/dispatcher/claim.ts`, around line 342):
   `rebase: stage.rebaseBefore && !(isClassicVerdictWorkflow(wf) && card.reviewed_sha && POST_REVIEW_STAGES.has(stage))`.
   Classic `code` has `rebaseBefore: true` only on Test and Finalize, and both are post-review stages. So a reviewed
   classic card is no longer rebased before any shift. The landing in `finalize.execute` still rebases. This is
   intended: design `docs/investigations/GWP-360-...md`, "The trap: classic rebases after the review" and acceptance
   item 6, "A classic card in Test/Docs/Finalize with `reviewed_sha` gets `prepare.rebase: false`". The GWP-360 branch
   updated `e2e/tests/test-loop.spec.ts` in the same way (`0bc8433fd`: "a reviewed card's merge conflict shows at the
   merge, not before Test"). It missed these two server tests.
2. **A real head in the test helper**: `test/helpers/shifts.ts` `startShift` now defaults `headSha` to `'abc1234'`
   instead of `'abc123'`. `SHA_RE` (`/^[0-9a-f]{7,64}$/`, `shifts.ts:1113`) rejected the old 6-character value, so cards
   in the helper-driven tests never recorded `reviewed_sha`. With the new value they do. That is what makes change 1
   apply in `bug-loop` and `rebase-conflict`. It also changes every `shift.start_sha` these tests see (failure 5).
3. **The landing gate** `landingCheck(card, await classicBound(tx, card))`
   (`apps/server/src/commands/verdict-binding.ts`). It is used in `baFinalizeEvents`, `requestFinalize`,
   `resolveLargeMergeIn` and `resolveRequirementGapIn`. On a classic card it fails closed when the review recorded no
   commit. If a head is recorded it returns `lapsed`/`unbound` (the card goes back to Build); if not, it returns
   `unbound` (refused).

#### 1. bug-loop: 'tester fail -> rework to Build -> review -> Test (GWP-214)'

- **Symptom:** `expected false to be true` at `bug-loop.test.ts:47`, `expect(tstart.prepare.rebase).toBe(true)`.
- **Root cause:** the card was reviewed by Rex, so it has `reviewed_sha = 'abc1234'` (change 2). The Test claim
  therefore sends `rebase: false` (change 1).
- **Intended:** yes (GWP-360 design, acceptance item 6). The rest of the test (rework to Build, same card, builder
  affinity, review, Test, Docs) does not depend on the rebase and is unaffected.
- **Fix (test, out of date):** assert the new rule instead of the old one:
  ```ts
  // A reviewed card is not rebased before Test: the reviewed commit is the one that is tested and landed (GWP-360).
  expect(tstart.prepare.rebase).toBe(false);
  ```
  This is a flipped assertion, not a removed one: it still checks the flag, now against the intended value.

#### 2. architect: 'investigation-only cards: record, then finalize'

- **Symptom:** `r.waitFor('command', f => f.command === 'finalize.execute', 15_000)` at `architect.test.ts:447` times
  out. `ok1.accepted` is still true.
- **Root cause:** an investigation-only card never passes Review or Test, so it has no `reviewed_sha` and no
  `tested_sha`. Its workflow is the default classic `code`, so `classicBound` is true. In `baFinalizeEvents`
  (`ba-finalize.ts:131`):
  - The architect shift started with a real head (`abc1234`), and since GWP-360 `leanHeadEvents` records a first
    observation for classic cards. So `head_sha` is set and `reviewed_sha` is not, and `landingCheck` returns
    `{ kind: 'lapsed', unbound: true }`.
  - The BA's `aom finalize` is then *accepted* with "Recorded. The review recorded no commit, so nothing was merged",
    and `landingLapseEvents` sends the card back to Build.
  - No `finalize.execute` is queued, so the test waits until it times out.
  - Without a recorded head the result would be `unbound`, and the finalize is refused. Either way the report never
    lands.
- **Intended:** **no.** The GWP-360 design never mentions investigation-only cards (no hit for "investigation" in it).
  Its fail-closed rule is for cards whose review should have recorded a commit (hand-moved cards, or cards reviewed
  before head tracking). An investigation-only card skips Review and Test by design (`outcome 'report'` → Finalize), so
  there is no verdict to bind. Today every investigation-only card on a classic workflow with its report in the
  repository loops back to Build instead of merging its report. This is a live product bug, not only a test failure.
  Vault reports are not affected, because `finalizeWithoutGit` returns before the gate.
- **Fix (code):** an investigation-only card is not verdict-bound. Make the single predicate say so, in
  `apps/server/src/commands/verdict-binding.ts`:
  ```ts
  /** Is the card on a classic workflow whose verdicts are bound to a commit (code v1 to v5 and variants on them)?
   * An investigation-only card never passes Review or Test (its report goes straight to Finalize): nothing to bind. */
  export async function classicBound(db: Queryable, card: Row): Promise<boolean> {
    if (card.investigation_only === true) return false;
    if (!card.workflow_version_id) return false;
    ...
  }
  ```
  - This one change covers `baFinalizeEvents`, `requestFinalize` (the owner's Finalize button), `resolveLargeMergeIn`,
    `resolveRequirementGapIn`, `keepsReviewedCommit` and the first-observation branch of `leanHeadEvents` (an
    investigation-only card no longer starts head tracking).
  - With `classicBound` false, `landingCheck(card, false)` falls back to `verdictLapse(card)`. That is `null` without
    a review or test SHA (and also when a head was recorded before the fix), so the gate returns `ok` with no
    `expectedSha`. The runner lands the branch tip, as it did before GWP-360.
  - The lean path (`verdictLapse`) is unchanged.
  - `claim.ts` checks `isClassicVerdictWorkflow` directly, but only together with `card.reviewed_sha`, which an
    investigation-only card never has. It needs no change.
- **Test:** the existing architect test is the regression test (it fails before the fix and passes after). Add one
  focused case in `apps/server/test/verdict-binding-classic.test.ts`. On a classic workflow, an investigation-only card
  whose architect shift recorded a head (`abc1234`) reaches `finalize.execute` from the owner's
  `POST /api/cards/:id/finalize` (the `requestFinalize` path), with no `expectedSha` in the payload and no
  `VerdictLapsed`/`unbound` message on the thread. Also keep a guard that an *ordinary* classic card with no review
  commit still fails closed. The existing GWP-360 tests in that file already do this: they must stay green unchanged.

### Merge B: `2a5f94709` — GWP-384 "Regression: project setting 'What the regression runs'", 2026-12-20 13:33

The merge's branch commits are `a6b47d9df` ("Store and apply the regression scope on the server: …, unit suites") and
`4fda7af99`. The new setting's defaults are `units: false` and `desktop: false`
(`packages/shared/src/runs/regression-scope.ts`, `REGRESSION_SCOPE_DEFAULT`). On a suite card:

- `checksBrief` now uses `regressionUnitSuites(s, repo, effectiveScope(card, project))`, so there are no
  `regressionUnits` under the default.
- `openUnits`/`openUnitSuitesOf` (`test-environments.ts`) await only the suites the scope selects.
- `recordSuiteResult` refuses a report for a unit suite that is off.

This is intended. GWP-384 design section 3 sets "Unit suites: **off** (CI)", and section 7 says "Default change. Today
unit suites run on every suite card; after this change they do not, by design (CI runs them)". Its acceptance table
lists "checksBrief sends no regressionUnits under the default".

#### 3. handoff-checks-units (2 failures)

- **Symptoms:**
  - `:176` `expect(start.brief.regressionUnits?.map(...)).toEqual(['unit shared'])` gets `undefined`.
  - `:234` the system notes do not contain 'did not run'.
- **Root cause:** the `unit suites of a suite card` block configures a confirmed unit suite but never turns on "Unit
  suites" in "What the regression runs". Under the new default:
  - The brief has no regression units.
  - `openUnitSuitesOf` returns `[]`, so `shifts.ts:639-649` posts no "The unit suite … did not run on … the
    workstation's runner is older than the release" note.
  - The third case (`:238`, "a measured pass lets the suite card pass") still passes, but only vacuously: its
    `test.suite` RPC is now refused ("is off for this run"), and nothing is awaited.
- **Which 'did not run' is meant:** the planning note asked this. It is the runner-version note in
  `shifts.ts:647`, not the runner's guard-test note (`apps/runner/src/checks/run.ts:751`). The server test never runs
  runner code. That note is still correct behaviour when unit suites are on and the runner has no `checks:2`.
- **Fix (test, out of date):** in the `describe('unit suites of a suite card')` block, turn unit suites on through the
  real API before each `regression()` call. The card snapshots `fields.regressionScope` at spawn, so the order matters:
  ```ts
  const unitsOn = () =>
    call('PUT', `/api/projects/${w.projectId}/regression-scope`, { scope: { units: true } });
  ```
  - Call it after `putSettings([unitShared])` and before `regression()` in all three cases, or once in a `beforeAll`
    of that describe block, since `freshState()` does not reset `projects.regression_scope`. Per-case calls are
    clearer.
  - Reset it in an `afterAll` of that block (`UPDATE projects SET regression_scope=NULL`, as
    `regression-scope.test.ts:27` does), so later blocks in the file keep the default.
  - `setRegressionScope` validates only newly added off-areas against the catalogs, so `{ units: true }` needs no
    catalog. `normalizeRegressionScope` fills in the other defaults.
  - No assertion changes. With the units on, all three cases again test what they say, and the third is no longer
    vacuous.

### Merge A again: the two remaining files

#### 4. rebase-conflict: 'a conflicting rebase before test sends the card to Rework with the files listed; no agent resolves it'

- **Symptom:** `expected false to be true` at `rebase-conflict.test.ts:45`, `expect(start.prepare.rebase).toBe(true)`.
- **Root cause:** the same as failure 1. The card was reviewed (`reviewed_sha = 'abc1234'`), so the Test claim does
  not ask for a rebase.
- **Why it shows only now:** GWP-411 (`ebfe1020a`, merged in `d47491101` at 13:08) wrote these tests on a branch that
  did not yet have GWP-360 (`b90f6e777`, 14:23). The two were developed in parallel, and the later merge did not adapt
  the earlier tests.
- **Intended:** yes (GWP-360). GWP-411's intent is unaffected: the server still routes a `rebase_conflict` rejection to
  Rework with the files listed, and only a builder picks it up. The other seven cases in the file use `p.reject` /
  `rebaseConflictEvents` / a finalize conflict and never read the flag.
- **Fix (test, out of date):** flip the assertion and say why, as GWP-360 did in the E2E test-loop spec:
  ```ts
  // A reviewed card is not rebased before Test (GWP-360): the runner's rejection here stands for a conflict it reports
  // at the shift start; the route to Rework is what this test checks. A conflict at the merge itself is covered below.
  expect(start.prepare.rebase).toBe(false);
  ```
  The finalize-time conflict, which is the path a real classic card now takes, is already covered by
  `'a real conflict at finalize does not count the pass that resolves it'` (line 220).

#### 5. full-suite: 'a mismatch files no bug card and raises one alert for the run'

- **Symptom:** `toEqual` at `full-suite.test.ts:347` fails. `targetMismatch` is
  `{ deployedCommit: '9f8e7d6', testedCommit: 'abc1234', … }`, and the test expects `testedCommit: 'abc123'`. The CI
  diff shows this object, which is why the card says "compares deployedCommit".
- **Root cause:** `suiteOutcomeEvents` (`commands/testing.ts:130`) records `testedCommit: headSha`, the tester shift's
  `start_sha`. That is the helper's default head, which GWP-360 changed from `'abc123'` to `'abc1234'` (change 2). The
  server code did not change. `deployedCommit` is parsed from the note and is still `9f8e7d6`.
- **Intended:** yes. The helper needed a real 7-character SHA for classic head tracking.
- **Fix (test, out of date):** use the helper's head in the note and in the expectation:
  - `failWith('Target mismatch: 9f8e7d6 (tests abc1234)\n…')`
  - `testedCommit: 'abc1234'`
  - `line: 'Target mismatch: 9f8e7d6 (tests abc1234)'`

  `full-suite.test.ts:54` (`run.start.prepare.rebase` true) is unaffected: a suite card has no `reviewed_sha`.

## Options considered

| Failure | Option | Verdict |
|---|---|---|
| 1, 4 | (a) flip to `toBe(false)` with a comment; (b) clear `reviewed_sha` by SQL so the old rebase reappears; (c) restore the classic rebase | **(a)**. (b) tests a state the product no longer produces. (c) would undo GWP-360 and bring back its "endless lapse" trap. |
| 2 | (a) exempt investigation-only cards in `classicBound`; (b) exempt them in `landingCheck`; (c) update the test to expect the send-back | **(a)**. It is one predicate, covers every caller (the gates, head tracking, the Test rebase), and keeps `landingCheck` pure. (c) would bless a live bug: investigation reports in the repository could never merge. |
| 3 | (a) turn units on in the test through the API; (b) change the default back to units on | **(a)**. The default is an owner-approved design decision of GWP-384. |
| 5 | (a) update the expected head; (b) give `p.run` a head parameter to keep `abc123` | **(a)**. A 6-character value is not a valid head any more; (b) only preserves an invalid value. |

## Design for the builder

### Files

- `apps/server/src/commands/verdict-binding.ts`: `classicBound` returns false for `card.investigation_only === true`
  (doc comment updated). This is the only product-code change.
- `apps/server/test/verdict-binding-classic.test.ts`: one new case (failure 2, "Test" above).
- `apps/server/test/bug-loop.test.ts:47`: flip to `toBe(false)` with a comment.
- `apps/server/test/rebase-conflict.test.ts:45`: flip to `toBe(false)` with a comment.
- `apps/server/test/full-suite.test.ts:336,349,350`: `abc123` → `abc1234`.
- `apps/server/test/handoff-checks-units.test.ts`: `unitsOn()` before each `regression()` in the `unit suites of a
  suite card` block, and an `afterAll` reset.
- No E2E spec change, no runner change, no migration, no API change. Docs: a CHANGELOG/what's-new line only if the
  project records bug fixes there: "An investigation-only card on a classic workflow merges its report again".

### Risks

- **The investigation-only exemption lands the branch tip unbound.** This is the pre-GWP-360 behaviour for these
  cards, and it applies only to cards that never had a verdict. A design shift's worktree is limited to docs and the
  report. Ordinary classic cards keep failing closed, and the existing GWP-360 tests prove it.
- **The causes were not confirmed by a run in this shift** (see "Method and limits"). If a before/after run disagrees
  with this table, the builder records the run and fixes the real cause. They must not weaken the assertion.
- **Other suites.** Other server tests that drive a suite card and expect unit suites to run would fail the same way as
  failure 3. A grep for `regressionUnits` / `openUnitSuitesOf` in `apps/server/test` finds no other file, but the full
  server suite run (test plan step 2) is the check.

## Acceptance criteria → design

| AC | Where |
|---|---|
| bug-loop GWP-214 passes | Failure 1: assertion updated to the GWP-360 rule |
| architect investigation-only passes without a timeout | Failure 2: `classicBound` exemption; `finalize.execute` is queued again. No timeout change |
| both handoff-checks-units cases pass; 'did not run' where expected | Failure 3: units turned on through the API; the shifts.ts:647 note appears again for the runner without `checks:2` |
| rebase-conflict and full-suite pass; deployedCommit as expected | Failures 4 and 5 |
| each failure names its merge, card, cause and fix | Findings table plus the five sections; the builder posts the before/after runs on the card |
| no weakened or skipped assertion; no new failures | Two assertions flipped to the intended value (not removed), three expected values updated, one test made non-vacuous; full `apps/server` run |
| green on PR #36 with GWP-446 merged | Test plan step 4 (after merge) |

## Test plan for the builder

1. Before the change, on this branch, run the five files and record the failures (they should match the table):
   `AOM_TEST_RUN_ID=<id> aom-env -- pnpm -C apps/server exec vitest run test/bug-loop.test.ts test/architect.test.ts test/handoff-checks-units.test.ts test/rebase-conflict.test.ts test/full-suite.test.ts`
2. Bisect confirmation (AC "names the merge"). Run the same command on each merge and on its first parent, and post
   both results on the card:
   - **`b90f6e777`** and its first parent `1f83af064`: bug-loop, architect, rebase-conflict and full-suite should be
     green on `1f83af064` and red on `b90f6e777`.
   - **`2a5f94709`** and its first parent `d47491101`: handoff-checks-units should be green on `d47491101` and red on
     `2a5f94709`.
   - Use a scratch copy or a detached worktree, never the card branch.
3. After the change: the five files are green, `verdict-binding-classic.test.ts` (with the new case) is green, then the
   full `apps/server` suite runs with no new failures.
4. The new verdict-binding case must fail without the `classicBound` line (mutation check). Say so in the handoff.
