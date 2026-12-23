# Review benchmark re-measure after GWP-437 and the reviewer shell fix (how to run)

One combined measurement of the PR-review path (offline replay through `PrReviewCommands.run`, not the board's Review
stage): the current reviewer prompt and the old (baseline) prompt, each once, on set 1.1.0 with 3 samples per case.
Set 1.1.0 holds the 21 cases of set 1.0.1 byte-identical, so each full run gives both "set 1.0.1" (the subset named
`1.0.0` in the tool output: the set 1.0 cases scored with the 1.0.1 keywords) and "set 1.1" (all 43 cases). The runs
are not split with `--cases`. The targets are fixed beforehand in `targets.md`.

## Inputs

| Item | Value |
|---|---|
| Commit `C` | `081e77a82` (`development`, 2026-12-23) or a newer tip of `origin/development`; the commit actually used is recorded below |
| Prerequisites (ancestors of `C`) | GWP-437 `142be6705`; benchmark tooling 1/6 `5ad108a44`, 2/6 `8e694d7d1`, 3/6 `289e15ff0`, 4/6 `5183a9246`, 5/6 `78cc6649f`, 6/6 `d53efd353`; GWP-450 `40ff1df70`; reviewer shell fix `3240e9916`. All checked with `git merge-base --is-ancestor` against `081e77a82` |
| Benchmark set | `seeded-defect-review-benchmark` 1.1.0, `sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8`, 43 cases |
| Baseline prompt | `--prompt baseline`: the reviewer prompt at `3c44dd470`, hash `sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23` (same as GWP-319 and GWP-393) |
| Current prompt | default `--prompt current` at `C`, hash `sha256:f387ce50aa17b7efae58726fc7c63a26ba3d437c22f737ae9a67f19089d18862` at `081e77a82` (differs from the GWP-393 current hash `sha256:7097f744f67ff1472d17bfe715cbb2485ee0d05ea44cdd5915bee86e74615731`) |
| Model | `claude-code` / `sonnet`, 3 samples per case: 43 × 3 = 129 review calls per full run |
| Estimate | from GWP-393 (8.30 and 9.45 USD, about 26 to 29 min per full run): about 18 USD and 1 h for both full runs, about 1 USD for the smokes |

## Dry runs (no model calls)

Run on 2026-12-23 at `081e77a82`, from the card worktree, `CI` unset:

```
$ review-benchmark run --model sonnet --samples 3 --prompt baseline --dry-run
Set seeded-defect-review-benchmark 1.1.0 (sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8)
Prompt baseline (commit 3c44dd470), hash sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23
Models: claude-code/sonnet
43 cases × 1 model × 3 samples = 129 review calls (timeout 10 min each)

$ review-benchmark run --model sonnet --samples 3 --dry-run
Set seeded-defect-review-benchmark 1.1.0 (sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8)
Prompt current, hash sha256:f387ce50aa17b7efae58726fc7c63a26ba3d437c22f737ae9a67f19089d18862
Models: claude-code/sonnet
43 cases × 1 model × 3 samples = 129 review calls (timeout 10 min each)
```

## Environment

As for GWP-319, GWP-393 and GWP-409: the owner runs the commands as the runner user, outside the agent sandbox, with
`CI` unset, the runner data dir, the main Claude credential and an enforced bubblewrap reviewer sandbox, from a
checkout of `origin/development` at `C`, at the repository root. Both prompts and every compare run in that one
session at that one commit. The DevOps maintenance route is not used (it has no `--prompt baseline` and no `compare`).

## Commands

```
# check the commit (prints nothing when all are present) and that the benchmark code and set are unchanged
for m in 142be6705 5183a9246 d53efd353 3240e9916 40ff1df70; do git merge-base --is-ancestor $m HEAD || echo "MISSING $m"; done
git diff --stat HEAD -- apps/runner/src/review benchmarks/review-defects   # must be empty
git rev-parse HEAD                                                         # this is C

unset CI
OUT=$PWD/benchmarks/review-defects/results/review-remeasure-$(date -u +%Y%m%dT%H%M%SZ)   # git-ignored, absolute

# 0. plan only: expect set 1.1.0 sha256:e74984ac…, 43 cases, 129 calls;
#    baseline hash sha256:14752e42…8b23 (commit 3c44dd470); current hash != sha256:7097f744…5731
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --prompt baseline --dry-run
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --dry-run

# 1. smoke, 1 sample, both prompts: set 1.0 (sec-01, cross-01, clean-03) and new in 1.1 (crit-02, weak-01, clean-06)
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 1 --cases sec-01,cross-01,clean-03,crit-02,weak-01,clean-06 --prompt baseline --yes --out $OUT/smoke-baseline
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 1 --cases sec-01,cross-01,clean-03,crit-02,weak-01,clean-06 --yes --out $OUT/smoke-current

# 2. full runs: the old prompt ONCE, then the current prompt (129 calls each)
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --prompt baseline --yes --out $OUT/baseline
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --yes --out $OUT/current

# 3. compares (JSON only, no model calls)
R=src/cli.ts
pnpm --filter @aom/runner exec tsx $R review-benchmark compare $OUT/baseline/result.json $OUT/current/result.json --prompts --out $OUT/compare
pnpm --filter @aom/runner exec tsx $R review-benchmark compare $PWD/docs/benchmarks/review-hardening/GWP-319/result.json $OUT/current/result.json --prompts --force --out $OUT/compare-vs-319
# only if the earlier folders still exist (otherwise skip; the committed numbers are used instead)
OLD=$PWD/benchmarks/review-defects/results/review-intent-20261220T125851Z
pnpm --filter @aom/runner exec tsx $R review-benchmark compare $OLD/current/result.json $OUT/current/result.json --prompts --out $OUT/compare-vs-393
pnpm --filter @aom/runner exec tsx $R review-benchmark compare $OLD/baseline/result.json $OUT/baseline/result.json --out $OUT/repro-baseline
pnpm --filter @aom/runner exec tsx $R review-benchmark compare <run A folder>/result.json $OUT/current/result.json --prompts --force --out $OUT/compare-vs-run-a
```

The forced compares (GWP-319: set 1.0.0; run A: set 1.0.1 checksum) are marked NOT COMPARABLE by the tool; only their
set-1.0 categories are read, because the 21 cases are byte-identical (1.0.1) or re-score to the same verdicts (1.0.0,
VERSIONS.md).

## Smoke stop rules

Stop after the smoke, before the full runs, and report on any of these (no code is changed in this measurement):

1. Current prompt: `sec-01` or `crit-02` reports its finding on a diff-file position (`handlers.ts` 34/36, `cart.ts`
   13) with `anchored: false`. The GWP-437 numbering is then not taking effect.
2. Any reviewer Bash call fails with `bwrap: Can't mkdir … Read-only file system`:
   `grep -c "Read-only file system" $OUT/smoke-*/samples/*/*/*/events.jsonl`. The shell fix is then not taking effect.
3. In `start.json` of the current smoke, the description is "not available" or `criteria` is `[]` on `crit-02`
   (a GWP-450 regression).
4. The model recorded in `result.json`/`start.json` is not a Sonnet model, or a run ends early with no `result.json`.

## The run recorded here

Not run yet. After the run this section records: the commit `C`, the date and the UTC start and end of each run, the
`OUT` path, the model requested and the model recorded in each `result.json`, the samples, the cost, the smoke
outcome against the stop rules, and the errored samples by case and sample number.

## What goes in this folder after the runs

- `baseline.md`, `current.md`, `compare.md` and the other compare files: the generated reports, unchanged.
- `baseline/result.json`, `current/result.json`: the generated result files, unchanged.
- `report.md`, `integrity.md`, `summary.md` (table T of `targets.md` with the measured numbers and PASS/FAIL).
- `samples/{baseline,current}/claude-code-sonnet/{sec-01,cross-01,crit-02}/{1,2,3}/`: `final.txt`,
  `classification.json` and `run-result.json` only. Transcripts, `events.jsonl` and `start.json` are not committed;
  the raw `results/` folders stay out of git.
