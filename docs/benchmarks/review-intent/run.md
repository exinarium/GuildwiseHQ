# Review benchmark: set 1.1 and the before/after prompt comparison (how to run)

The runs below measure the PR-review path (offline replay through `PrReviewCommands.run`), not the board's Review
stage. Each full run covers set 1.0 (the 21 cases without `addedIn`) and the 22 cases new in 1.1, so two full runs give
all four columns of the comparison: set 1.0 and set 1.1, each on the baseline and on the current prompt.

## Inputs

| Item | Value |
|---|---|
| Benchmark set | `seeded-defect-review-benchmark` 1.1.0, checksum in `benchmarks/review-defects/manifest.json` and `VERSIONS.md` |
| Baseline prompt | `--prompt baseline`: the reviewer prompt at `3c44dd470` (the commit before intent, scope and test-quality review), combined hash `sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23` (equal to the GWP-319 run). No intent context |
| Current prompt | default `--prompt current`: the prompt in the tree, with the PR body (`pr.md`) and the linked card as untrusted intent context; no `CLAUDE.md` |
| Model | `sonnet`, 3 samples per case: 43 cases × 3 = 129 review calls per full run |
| Estimate | from GWP-319 (63 calls, 4.31 USD, 13 min): about 9 USD and 25 to 30 minutes per full run |

## Environment

As for GWP-319: run as the runner user, outside the agent sandbox, with `CI` unset, the runner data dir, the main
Claude credential and an enforced bubblewrap reviewer sandbox. Run from a source checkout at the commit under review,
from the repository root. Pick an output folder outside git, for example `OUT=$HOME/review-intent-runs`.

## Commands

```
# 0. plan only: prints the set version and checksum, the prompt label, commit and hash, and the call count
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --prompt baseline --dry-run
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --dry-run

# 1. smoke: one new case per category and one new clean case, both prompts
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 1 --cases scope-01,bloat-01,crit-01,weak-01,clean-06 --prompt baseline --yes --out $OUT/smoke-baseline
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 1 --cases scope-01,bloat-01,crit-01,weak-01,clean-06 --yes --out $OUT/smoke-current

# 2. full runs
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --prompt baseline --yes --out $OUT/baseline
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --yes --out $OUT/current

# 3. comparison (same set checksum, different prompts)
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark compare $OUT/baseline/result.json $OUT/current/result.json --prompts --out $OUT/compare
```

Keep, as for GWP-319, each run's `staged.json` and the refs and status of every case's host and clone.

## The run recorded here

Run on 2026-12-20 by the owner, as the runner user, with `CI` unset, from a separate copy of the source at
`05558e9ae`. `OUT` was `benchmarks/review-defects/results/review-intent-20261220T125851Z`, with `smoke-baseline`,
`smoke-current`, `baseline`, `current`, `compare` and `staged`. The dry runs and both smoke runs exited 0. The
baseline full run took 13:01 to 13:27 UTC (8.30 USD), and the current full run 13:27 to 13:56 UTC (9.45 USD).

## What goes in this folder after the runs

- `baseline.md`, `current.md`, `compare.md`: the generated `report.md` of each run and of the comparison, unchanged.
- `report.md`: the two prompts (label, commit, hashes), model, samples, set version and checksum; per-category catch
  rates with intervals for set 1.0 and set 1.1 on both prompts; false alarms (overall, 1.0 clean, new clean, by kind);
  the acceptance table (each new category at least 70 % on the current prompt, clean false alarms at most 10 %, no 1.0
  category significantly lower) with PASS or FAIL; every 1.0 category that is lower, named and explained from the
  sample folders.
- `integrity.md`: one record per call, reviewed head equals staged head, errored samples never scored, hosts and set
  unchanged.
- The raw `results/` folders stay out of git.

If a threshold fails, the report says so with the numbers; the cases and the scoring are not changed after a run.
