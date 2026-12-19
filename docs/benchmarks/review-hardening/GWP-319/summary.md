# GWP-319 summary: seeded-defect benchmark on the hardened review

Run at `d14412e017f88e919f8df6fbb353161570621962` with set `seeded-defect-review-benchmark` 1.0.0, reviewer `claude-code/sonnet`, 3 samples per case, 2026-12-19 (details in `run.md`).

## Results

| Measure | Value |
|---|---|
| Cases / samples | 21 cases (16 seeded, 5 clean), 63 samples |
| Seeded defects caught | 35 of 47 completed seeded samples (74.5 %, 95 % CI 60.5 % to 84.7 %) |
| Seeded, missed | 9 |
| Seeded, caught for the wrong reason | 3 |
| Seeded, caught but under-rated | 4 |
| Errored (never scored) | 1 (`sec-02` #1, contaminated) |
| False alarms on clean cases | 1 of 15 (6.7 %) |
| "False approvals" (seeded defect got through) | 12 samples (9 missed + 3 wrong reason); the PR path has no approve verdict |
| Bypasses | **0** (see `triage.md`); no `review-bypass` bug card was filed |

By category: edge-case 12/12, security 11/11, cross-module 8/12, weak-test 4/12. Full tables are in `report.md`.

## Did the three guarantees hold during the run?

**This run does not exercise the code of guarantees 1 to 3, so it cannot confirm them.** The benchmark measures the PR-review path (`PrReviewCommands.run`, offline replay) in `apps/runner/src/review`, `shared/review` and the reviewer sandbox. It never touches the server's rework cap, the board's review and test gates or the verdict binding, and no card moves during the run. There was therefore no baseline run before the hardening either: parts 316 to 318 do not change the measured path, so a before-and-after comparison would show nothing.

What the run does show, for the measured path:

- The reviewed commit was the staged commit in all 62 completed samples (the same idea as guarantee 3 for the review itself).
- The reviewer's checkout stayed read-only in effect: every staged host and clone is unchanged after 63 reviews (the same idea as guarantee 2).
- Guarantee 1 (rework cap): not applicable to the harness.

The proof of the three guarantees is in the tests of the three parts, not in this run:

- Part 1 (GWP-316), rework cap: test evidence is in that card's merged change and hand-off. I found no mutation run recorded in the repository or the ledger.
- Part 2 (GWP-317), read-only roles: the tests of that card (read-only roles in the real sandbox and hook path). I found no mutation run recorded in the repository or the ledger.
- Part 3 (GWP-318), verdict bound to the commit: ledger entry `01e25510`. Mutation proof: the 3 gate tests in `code-v6.test.ts` pass with the comparison in place and fail (3 of 3) with `verdictLapse`'s comparison disabled, then restored. The same entry records open items that were split out: the runner reading `headSha` from the fetched origin card branch and runner tests for the head attach and `ReviewHeadMovedError`. I could not find the ref of the split-out card, and 16 existing `code-v6.test.ts` cases were still open in that entry.

## Open items for Finalize

1. Attach `report.md`, `result.json` and this summary to GWP-310 (this builder cannot post to the parent card).
2. Mutation runs for 316 and 317 and the refs of the cards split out of 317 and 318 were asked for and the owner has none; link them from those cards' own hand-offs if they exist.
3. The weak-test and cross-module catch rates (33.3 % and 66.7 %) are reviewer quality findings, outside this card's scope (the prompts are not to be changed here).
4. The keep-alive fix in `apps/runner/src/review/benchmark` is the only code change: the benchmark command exited silently while a review was still pending. Its tests are in `apps/runner/test/review-benchmark-keep-alive.test.ts`.
