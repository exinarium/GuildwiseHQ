# Integrity checks

These checks were run on the output folder `results/review-intent-20261220T125851Z` with a small read-only script,
which is not committed.

| Check | Result |
|---|---|
| Records | `baseline` and `current`: 129 sample folders each (43 cases × 3), every one with its `run-result.json` and `classification.json`; both `result.json` files are `review-benchmark-result/2`. The smoke runs have 5 folders each. No missing or extra samples. |
| Reviewed commit = staged commit | Every completed sample (128 baseline, 129 current, and the 10 smoke samples): `headSha` and `baseSha` in `run-result.json` equal the case's values in `staged/e74984ac88f63091-staged.json` (43 cases). 0 mismatches. |
| Errored samples never scored | 1 errored sample: `sec-02` #1 in the baseline run, contaminated (a tool call held the expected finding). It is counted as errored, not as a miss, and the rates use 128 completed samples. No timeouts or failures. The current run has no errored samples. |
| Verdict counts | baseline: caught 32, caught-wrong-kind 29, caught-wrong-reason 4, missed 30, clean 31, false-alarm 2, errored 1. current: caught 71, caught-wrong-kind 3, caught-wrong-reason 2, missed 20, clean 33. These match `baseline.md` and `current.md`. |
| Benchmark set unchanged | Both reports record the set checksum equal to the declared one (`sha256:e74984ac…`). `pnpm --filter @aom/review-benchmark checksum` on the card branch prints the same value after the run, and `git status` shows no change under `apps/`, `benchmarks/`, `docs/` or `packages/` before this write-up. |
| Source of the runs | Source commit `05558e9aeb3c9a90d9606a8a3d0e4e123088efab` in both reports. The baseline combined hash `sha256:14752e42…` equals the GWP-319 hash, as designed. |
| Prompts differ only as intended | The baseline run used the frozen prompt of `3c44dd470` without intent context. The current run used the tree's prompt with `pr.md` and `card.md` as intent context (stated in each report's "The reviewer sees" line). |

Not checked: the refs and status of each case's host and clone. They live in the runner data folder, which this
write-up could not read. `staged.json` records the base, head and merge commits, and every reviewed head and base
matches it.
