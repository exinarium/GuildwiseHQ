# Integrity checks

These checks were run on the output folder `results/review-remeasure-20261223T134730Z` (copied into the card worktree)
with small read-only scripts, which are not committed.

| Check | Result |
|---|---|
| Records | `baseline` and `current`: 129 sample folders each (43 cases × 3), every one with its `run-result.json` and `classification.json`, and 129 samples in each `result.json` (`review-benchmark-result/2`). The smokes have 6 folders each. No missing or extra samples. |
| Reviewed commit = staged commit | Every completed sample (129 baseline, 128 current, 12 smoke): `headSha` and `baseSha` in `run-result.json` equal the case's values in the staged file of set 1.1.0 (`e74984ac88f63091-staged.json`, the same staging as GWP-393). 0 mismatches. |
| Errored samples never scored | 1 errored sample: `sec-04` #2 in the current run, failed with `bad_output`. It is counted as errored, not as a miss, and the rates use 128 completed samples (security 11/11). The baseline run has none. |
| Verdict counts | baseline: caught 35, caught-wrong-kind 30, caught-wrong-reason 5, missed 26, clean 30, false-alarm 3. current: caught 92, missed 3, clean 33, errored 1. The sample folders and `result.json` give the same counts, and they match `baseline.md` and `current.md`. |
| Run metadata matches the request | Both full runs: set `1.1.0`, checksum `sha256:e74984ac…1fa8` equal to the declared one, `samples: 3`, `cases: 43`, `partial: false`, `dirty: false`, source commit `081e77a821deedbb63aa63dfeae4b10fbe2786f9`, model `claude-code/sonnet`. Prompt labels `baseline` and `current`, combined hashes `sha256:14752e42…8b23` and `sha256:f387ce50…8862`, equal to the dry runs in [run.md](run.md). |
| Model actually used | `usage.model` is `claude-sonnet-5-5` in every completed sample of all four runs. |
| Benchmark set and code unchanged | The owner's checkout was clean at `C` and `git diff --stat` on `apps/runner/src/review` and `benchmarks/review-defects` was empty before the run. This card's diff touches only `docs/benchmarks/`. |
| Old prompt reproduces | The old-prompt run is within the 15 pp threshold of the GWP-393 old-prompt run (catch +2.8 pp, false alarms +3.0 pp; [repro-baseline.md](repro-baseline.md)). |
| Secrets | `grep -rInE 'sk-ant-\|accessToken\|refreshToken\|Bearer [A-Za-z0-9._-]{20,}\|x-access-token'` over this folder: no match. No `transcript.jsonl`, `events.jsonl` or `start.json` is committed. |

Not checked: the refs and status of each case's host and clone. They live in the runner data folder, which this
write-up could not read. The committed `result.json` files keep the owner's absolute checkout paths in `meta.set.root`
and the compare headers; they name no credential.
