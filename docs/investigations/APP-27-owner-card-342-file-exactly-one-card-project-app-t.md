# APP-27: make lint on development green again after the game files tests

## The question

The hosted check "Typecheck and lint" fails on `development` (commit `6e406f8ee`) with one error:
`e2e/tests/game-files.spec.ts` is not in Biome style. Three things are asked:

1. Format that one file with the repository's own Biome, with no change in what it tests.
2. Explain why this was not caught before the merge, checked against the history.
3. Propose (not build) a small change that makes sure files a tester changes are formatted or linted before merge.

## Findings

### 1. The error and the fix (checked at `6e406f8ee`)

- `pnpm lint` runs `node scripts/check-plain-words.mjs && biome check .` (Biome 2.6.6, the repository's `biome.json`).
  It ends with `Found 1 error.` and 7864 warnings.
- `pnpm exec biome check --diagnostic-level=error .` shows that the one error is a **format** diagnostic in
  `e2e/tests/game-files.spec.ts`. There are no lint-rule errors and no import-order errors in the file. Warnings do
  not fail the command and are not part of this card.
- I ran `biome check --write` through stdin (so the worktree did not change) and compared the output with the file:
  - 267 lines before, 294 after, 47 changed lines in the diff.
  - With all whitespace removed, the only difference is **6 added trailing commas** (`trailingCommas: "all"` in
    `biome.json`). Everything else is line breaks and indentation around long lines: the import of
    `game-fixtures.ts`, the `expectNoGitWords` assertion, `cardCount`, `browser.newContext(...)`, the pairing-code
    line, the `bootstrap_steps` poll, `page.context().browser()!.newContext(...)` and the `gf-close` click chain.
  - Running the fixed output through the same command again gives the same bytes, so the result is stable.
  - The 7 `test(...)` blocks are unchanged (see the list below). The steps, assertions, screenshot names and
    fixtures are the same.
- Blob before: `b6961d82d`. The expected blob after the fix is `3c647fc24`. The builder can compare with
  `git hash-object e2e/tests/game-files.spec.ts`. This is a check only: if Biome is updated, the formatter's output
  decides.

The 7 tests, which must be the same before and after:

1. `start a project from the example game: its Game files part lists the first upload`
2. `a project that was not started from files has no Game files part`
3. `Add files offers exactly two choices; Cancel leaves the project unchanged`
4. `extra pictures and sounds: new and changed, no taken-out list, nothing removed`
5. `a newer version of the whole game: new, changed and taken out are listed before anything is sent`
6. `the same files as last time: "Nothing new", no upload and no card`
7. `Send: a new upload appears in the Game files part with a card, and Add files waits`

### 2. Root cause, checked against the APP-19 history

Git history of the APP-19 branch (merge `543b1b456`, 2027-01-02 10:59 +0200):

| Commit | Time (+0200) | What | Who |
|---|---|---|---|
| `4a25776ea` | 09:02 | last product-code commit on the branch | builder |
| `510a7a271` | 09:39 | **creates** `e2e/tests/game-files.spec.ts` (267 lines) | tester |
| `41b0d7c0d` | 09:39 | registers the `game-files` project in `e2e/playwright.config.ts` | tester |
| — | — | tester asks: "nothing has run, not even a typecheck" (ledger `996a3b9d`); the locked install and build are then done in the worktree | tester / owner |
| `ac4376816` | 10:37 | one-line typing fix in the spec (`gf-close` click) | tester |
| `543b1b456` | 10:59 | merged into `development` | runner |

I piped each version of the spec through `biome check --write` and compared the output with the input:

- `510a7a271`: **not formatted**
- `41b0d7c0d`: **not formatted**
- `ac4376816`: **not formatted**

The card's note needs one correction and one addition:

- **Correction.** The tester did not *change* a clean file after the builder's checks. The tester **created** the
  file after the builder's last commit, and it was never in Biome style, from its first commit on. The last edit,
  `ac4376816`, did not cause the error. The builder's handoff checks ran on a tree where the file did not exist yet, so
  they could not see it.
- **Addition.** The tester wrote and committed the spec while the worktree had no dependencies installed, so no Biome
  and no typecheck could run in that shift (ledger `996a3b9d`). The final tree (`ac4376816`) was handed on and merged
  without any Biome run that blocked on it.
- **Open point, not settled from the repository.** By design, the runner runs the project's confirmed checks (format,
  lint, typecheck) over the whole repository at a tester's `aom test pass` as well (`supervisor.ts` ~9997, the
  `isHandoffCheckRole` gate; `packages/shared/src/roles/builtin.ts` tester text; `docs/RUNNER.md` "Handoff checks").
  If `biome check` was a confirmed check for APP, the tester's pass at `ac4376816` should have been refused, and it was
  not. So for APP either no confirmed check runs Biome over the whole repository, or the tester's final pass did not go
  through the check gate. One more fact points to the first: the plain-words hit fixed in `709974acb` was added by the
  APP-22 builder in `53153f0a2` (07:08). Three more builder commits followed it, and it still merged with APP-22
  (`4c5d2b653`). A confirmed `pnpm lint` check would have refused that builder's handoff. The confirmed-check list is
  project configuration on the server, not in the repository, so I cannot read it from here. **The shift that builds
  this card must look at its brief's "Checks on handoff" section and write down whether a Biome or `pnpm lint` check is
  listed.** That answer decides which proposal below is needed.

### 3. What already exists in the runner (for the proposal)

- `apps/runner/src/devops/conflict-autofix.ts`: `biomeFixPlans(worktree, suites, scope)` finds the confirmed check
  suites that run Biome (directly or through a package script such as `pnpm lint`) and builds one
  `biome check --write --no-errors-on-unmatched --files-ignore-unknown=true <files>` run per suite folder.
  `applySafeFixes(...)` runs those plans in the check sandbox (no network), restores changes outside the scope and
  commits the rest as a separate commit ("Apply safe lint and format fixes to the conflict resolution"). Today it is
  used only by `ShiftSupervisor.conflictPreMoveChecks` (`supervisor.ts` ~9118, GWP-634) on conflict resolutions.
- `apps/runner/src/checks/run.ts` `runHandoffChecks`: at a builder's handoff, findings only in E2E content are
  `deferred` and owed by the tester. At a tester's handoff the same checks block. So the design already expects the
  tester's handoff to catch exactly this error, as long as a Biome check is confirmed for the project.
- `supervisor.ts` `handoffChecks` (8198): first commits a tester's leftovers (`leftoversCommit`), then runs the checks
  on the committed tree. That is the natural place for an autofix step for a tester.

## Options for the process fix (proposal only, nothing of this is built in APP-27)

| # | Change | Where | What it does | Cost | Limits |
|---|---|---|---|---|---|
| A | Confirm `pnpm lint` (or `biome check .`) as a handoff check for APP | Project settings, "Checks on handoff" (server config, no code) | every builder, tester and writer handoff runs Biome and plain words on the whole repository; a tester's E2E format findings then refuse `aom test pass` | none in code; every handoff gets about 3 s of Biome plus the plain-words scan | only helps if it is missing today; the tester still has to run the fix by hand |
| B | Safe Biome fixes on a tester's changed E2E files before the tester's handoff checks | `apps/runner/src/shifts/supervisor.ts` `handoffChecks`, right after `leftoversCommit`, for `roleKey === 'tester'`; reuses `biomeFixPlans` and `applySafeFixes` unchanged | scope = the card's changed paths under the project's `e2eGlobs`; runs `biome check --write` (never `--unsafe`), commits "Apply safe lint and format fixes to the test files" on the card branch, then the normal checks judge that commit | about 40 to 60 lines in the supervisor plus 3 or 4 supervisor tests (fixed, unchanged, no Biome suite so skipped, fix step failed so the pass is not refused by the fix step itself); one extra Biome run of a few seconds per tester pass | needs A (it keys off a confirmed Biome suite, like GWP-634); needs installed dependencies (the same limit as the checks themselves) |
| C | One line in the tester role text: "run `pnpm exec biome check --write <the E2E files you changed>` before `aom test pass`" | `packages/shared/src/roles/builtin.ts` (tester instructions) | asks the tester to do the fix by hand | a few words | relies on the agent; does nothing when dependencies are missing, as in APP-19 |
| D | A git pre-commit hook (lefthook or husky) | repository root | formats on every commit | new dev dependency, hooks on every contributor's machine | agents may not add hooks, commits use `--no-verify`, so it would not help here; rejected |

**Recommendation.** First **A**: look at the check list. If no Biome check is confirmed for APP, adding one is the
whole fix. The existing tester gate then refuses an unformatted spec before merge, with no code change. If the team
also wants the fix applied automatically instead of a refusal and a second pass, **B** is the small code change. It
reuses the GWP-634 functions as they are, so it is a separate runner card (priority normal). Skip C and D.

## Design for this card

### Files

- **Changed:** `e2e/tests/game-files.spec.ts` only, with formatting made by Biome itself.
- **Not changed:** `biome.json`, `package.json` scripts, `e2e/playwright.config.ts`, `e2e/support/*`,
  `packages/shared/test/helpers/*`, product code, the runner, CI workflows. No ignore comments and no ignore entries.

### Who makes the change

The whole change is in E2E test content (`e2e/**`, a project E2E glob). Builders may not edit those files, and the
runner removes a builder's changes under `e2e/`. So the card is handed on as **tests-only**: the tester works the
build stage and makes the change. If the tests-only route is refused (no tester hired), a builder gets the card, and
its change will not survive: the builder says so plainly in the handoff, and the tester then runs the command below in
the test step.

### Steps

1. Before: `pnpm lint`, then confirm `Found 1 error.` and that
   `pnpm exec biome check --diagnostic-level=error .` names only `e2e/tests/game-files.spec.ts`.
2. Fix: `pnpm exec biome check --write e2e/tests/game-files.spec.ts` (safe fixes only, never `--unsafe`).
3. After: `pnpm lint` exits 0 (warnings allowed, no errors). `pnpm typecheck` shows no new errors.
4. `git diff --stat 6e406f8ee` (or the card base) lists only `e2e/tests/game-files.spec.ts`. Reading the diff shows
   only line breaks, indentation and 6 trailing commas. Optionally, `git hash-object` gives `3c647fc24`.
5. List the tests: from `e2e/`, `pnpm exec playwright test --list --project game-files` before and after gives the
   same 7 names (see the list above). If `--list` cannot start here, compare `grep -n "^test(" e2e/tests/game-files.spec.ts`
   before and after.
6. Look at "Checks on handoff" in the shift brief and write in the handoff whether a Biome or `pnpm lint` check is
   listed. This closes the open point in the root cause.

### Risks

- Almost none: 47 changed lines, whitespace and trailing commas only. Step 5 guards against a test being lost.
- A newer Biome on `development` could format differently. The formatter's output decides, not the blob hash.

## Acceptance criteria mapped to the design

| Criterion | How it is met |
|---|---|
| `pnpm lint` has no errors on the whole repository | step 2 removes the only error (checked at `6e406f8ee`, no other errors); step 3 proves it |
| Same tests, diff is Biome formatting only | the trailing-comma-only content diff above; step 5 compares the 7 test names |
| No other file changes | step 4, `git diff --stat` shows one file |
| Root-cause note on the card, checked against APP-19 | section 2 (timeline and per-commit format check), also posted on the card thread; step 6 closes the open point |
| Proposal (where, what, cost) or a reasoned "none fits"; nothing built | section "Options", recommendation A then B; no runner, config or role change in this card |
| Handoff says whether the `e2e/` change survived | tests-only route, so the tester's change is kept; on the builder fallback, the builder says it did not survive and gives `pnpm exec biome check --write e2e/tests/game-files.spec.ts` |
