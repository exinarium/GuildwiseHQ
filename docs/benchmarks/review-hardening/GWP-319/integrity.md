# Integrity checks

Checked from the files in this folder with a small read-only script (not committed).

| Check | Result |
|---|---|
| Records | 63 samples in `result.json`; 63 "reviewing" lines in `run.log`; every sample folder has its `run-result.json`. No extra review calls. |
| Reviewed commit = staged commit | All 62 completed samples: `run-result.json` `headSha` and `baseSha` equal the case's `staged.json` values. 0 mismatches. |
| Errored samples never scored | 1 errored sample (`sec-02` #1, contaminated: a tool call held the expected finding). It is counted as errored, not as a miss: rates use 62 completed samples. No timeouts, no failures. |
| Staged hosts unchanged | All 21 cases: `host.git` has exactly `refs/heads/main` = merge commit and `refs/pull/1/head` = head commit from `staged.json`; the clone's `main`, `origin/main` and `origin/HEAD` are all the merge commit; clone status is `## main...origin/main` with no change. |
| Benchmark set unchanged | The card branch is `d14412e01` and the working tree under `apps/`, `benchmarks/` and `docs/` showed no change before this write-up. The run's own report records the set checksum equal to the declared one. |
| Source of the run | Source commit in `report.md` equals `d14412e01`. |

Not checked: the worktree HEAD, refs and status before the run (not recorded), and a before/after hash of the set folder. The set checksum in the report covers the second.
