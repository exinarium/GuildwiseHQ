# Review hardening (GWP-316 to GWP-319): did the three guarantees hold?

State of `development` at `35b5c64ec` (2026-12-20). Verdict rule: HELD needs merged tests plus a recorded run showing
they fail without the check; NOT HELD needs a known break in the current code; otherwise NOT SHOWN.

## Conclusion

Verdict-to-commit binding (GWP-318) is HELD; the rework cap (GWP-316) and read-only roles (GWP-317) are NOT SHOWN: their tests are merged but no mutation run is on record.
GWP-316's cap also had a claim grant gap until GWP-353 (merged `177f59670`).
Open: GWP-358 (GWP-317 gaps G4, G5, worktree `.git` repoint) and GWP-360 (classic workflows) are not merged, and the server still accepts a verdict without a head.
The seeded-defect benchmark (catch rate 74.5 %, false-alarm rate 6.7 %) measures the PR-review path only and is no proof of any guarantee.

## 1. The rework cap is hard (GWP-316): NOT SHOWN

- Design: [docs/investigations/GWP-316-review-hardening-1-4-the-rework-cap-is-hard-with-a.md](../../../investigations/GWP-316-review-hardening-1-4-the-rework-cap-is-hard-with-a.md); merged `2726ad67e`.
- Tests: [apps/server/test/stop-loss-hard.test.ts](../../../../apps/server/test/stop-loss-hard.test.ts), [apps/server/test/ceo-authority.test.ts](../../../../apps/server/test/ceo-authority.test.ts) (design section "Tests", cases 1 to 14).
- Mutation proof: required by the design (`limitReached` → null; claim flags removed; `ceoArbitrationRefusal` → null). Not on record, neither in the ledger nor in the repository; the owner holds no separate run.
- After the merge, GWP-353 (done) found the claim grant too wide: an owner forward approval or a needs-split "build" answer, and a person event that did not send the card to the claimed stage, counted as a grant. So a build pass past the budget was possible without a stop-loss decision. Fixed and tests extended in `177f59670` ([docs/investigations/GWP-353-part-of-2-0-before-the-production-release-rework-c.md](../../../investigations/GWP-353-part-of-2-0-before-the-production-release-rework-c.md)). Its mutation check is not on record either.

## 2. Read-only roles cannot write (GWP-317): NOT SHOWN

- Design: [docs/investigations/GWP-317-review-hardening-2-4-read-only-roles-cannot-write.md](../../../investigations/GWP-317-review-hardening-2-4-read-only-roles-cannot-write.md); merged `f5cdc147b`.
- Tests: [apps/runner/test/readonly-roles-guard.test.ts](../../../../apps/runner/test/readonly-roles-guard.test.ts), [apps/runner/test/readonly-roles-guard-supervisor.test.ts](../../../../apps/runner/test/readonly-roles-guard-supervisor.test.ts) (R1–R7, T1–T4, G3 in design section 5.3), [apps/runner/test/readonly-roles-sandbox-real.test.ts](../../../../apps/runner/test/readonly-roles-sandbox-real.test.ts) (sections 5.1 and 5.2; skipped without a real `claude` and bwrap).
- Mutation proof (design section 5.4, mutations 1 to 4): not on record. No unskipped run of the real-sandbox file is on record either (asked for in ledger `5555392a`).
- Not yet covered, split to GWP-358 (stage build, status queued, not merged; ledger `6c6defac`):
  - G4: other branches, tags, `refs/replace` and `refs/notes` moved by a read-only role when the sandbox fails get only a warning, and no re-check of other refs after an accepted report.
  - G5: writes to `.git` config (`core.hooksPath`, `includeIf`), `hooks/*`, `info/*` and `objects/info/alternates` are protected by the sandbox only.
  - A read-only shift that repoints its worktree `.git` file can hide a branch move from the rollback (backlog `a30679b4`).

## 3. Verdicts are bound to the tested commit (GWP-318): HELD

- Design: [docs/investigations/GWP-318-review-hardening-3-4-verdicts-are-bound-to-the-tes.md](../../../investigations/GWP-318-review-hardening-3-4-verdicts-are-bound-to-the-tes.md); merged `bc8eec4db`.
- Tests: [apps/server/test/verdict-binding.test.ts](../../../../apps/server/test/verdict-binding.test.ts), [apps/server/test/code-v6.test.ts](../../../../apps/server/test/code-v6.test.ts), [apps/web/src/test/verdict-rows.test.ts](../../../../apps/web/src/test/verdict-rows.test.ts), [packages/shared/test/non-code-paths.test.ts](../../../../packages/shared/test/non-code-paths.test.ts).
- Mutation proof (ledger `01e25510`): the three gate tests in `code-v6.test.ts` pass with `verdictLapse`'s comparison in place, fail 3 of 3 with it disabled, and pass again when restored:
  - "is invalid after the head moves: the review is for the old commit, so nothing is approved and the card goes back to Build"
  - "a finalize after the head moved lapses the review: nothing is merged and the card returns to Build"
  - "a finalize after only the tested commit moved lapses the test pass: back to the test deploy"

  Recorded at `482fa271b`. That commit is not on `development`; the same patch is there as `5c5e071bb`. Only this mutation is on record; the other targets in the design (`reviewCarry`/`testCarry`, the `msg.headSha` check) are not.
- Runner part split to GWP-359: done, merged `60a83be20` ([docs/investigations/GWP-359-verdicts-bound-to-the-tested-commit-runner-the-ver.md](../../../investigations/GWP-359-verdicts-bound-to-the-tested-commit-runner-the-ver.md)). The head comes from the runner's recorded card-branch tip, not from the fetched origin card branch, because origin has no card branches while a card runs (ledger `4c5a0994`). Tests: [apps/runner/test/verdict-head.test.ts](../../../../apps/runner/test/verdict-head.test.ts), [apps/runner/test/verdict-head-supervisor.test.ts](../../../../apps/runner/test/verdict-head-supervisor.test.ts). Its mutation run is not on record.
- Limits: the classic workflows (v5 and earlier) are not checked until GWP-360 (stage build, status queued, not merged). The server accepts a verdict with no head (`verdictHeadProblem` in `apps/server/src/commands/shifts.ts`), so an older or modified runner can bypass the check; GWP-359's design names this as a follow-up, and no card exists for it yet. The verdict covers the lean workflows with a current runner.

## 4. Benchmark (GWP-319)

Re-measured after GWP-437 and the reviewer shell fix (set 1.1.0, which holds set 1.0.1, current and old prompt): see
[../../review-remeasure/GWP-510/summary.md](../../review-remeasure/GWP-510/summary.md).

- Run `full-20261219T055350Z` at `d14412e01` (same tree as `6db957fab`), `claude-code` / `sonnet`, 3 samples × 21 cases = 63 calls, on the owner's devbox. Smoke run `smoke-20261219T055317Z` before it: `edge-01`, one sample, caught.
- Numbers, copied from [report.md](report.md):

| Measure | Value |
|---|---|
| Catch rate (seeded) | 74.5 % (35/47, 95 % CI 60.5 %–84.7 %) |
| False-alarm rate (clean) | 6.7 % (1/15, 95 % CI 1.2 %–29.8 %); the false alarm is `clean-03` sample 3 |
| Caught, wrong reason | 3 |
| Caught but under-rated | 4 |
| Misses by case | test-01 2/3, test-03 3/3, cross-01 2/3, cross-03 1/3, cross-04 1/3 |
| By category | edge-case 100.0 % (12/12), weak-test 33.3 % (4/12), cross-module 66.7 % (8/12), security 100.0 % (11/11) |
| Samples | 63 (48 seeded, 15 clean); completed 62, errored 1 (contaminated 1: `sec-02` #1) |

- Bypasses: 0 ([triage.md](triage.md)).
- Caveat: every sample logged "Claude Code version unknown: starting without --system-prompt-snapshot off"; it did not stop any review ([run.md](run.md)).
- Scope (GWP-319 finding F2, [docs/investigations/GWP-319-review-hardening-4-4-run-the-seeded-defect-benchma.md](../../../investigations/GWP-319-review-hardening-4-4-run-the-seeded-defect-benchma.md)): the run drives the PR-review path (`PrReviewCommands.run`, offline replay). None of GWP-316, 317 or 318 changes that path, so the run measures review quality only and is not used as proof of any guarantee above.
- Files: [run.md](run.md), [report.md](report.md), [result.json](result.json), [integrity.md](integrity.md), [triage.md](triage.md). The raw run folder and the smoke run stay on the devbox and are not in git.
