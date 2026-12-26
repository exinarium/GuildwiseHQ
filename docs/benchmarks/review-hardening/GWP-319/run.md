# Seeded-defect benchmark run (GWP-319)

What was run, and how.

| Item | Value |
|---|---|
| Source commit | `d14412e017f88e919f8df6fbb353161570621962` (same tree as `6db957fab`). It contains the parts 1 to 3 merges (316, 317, 318), the review benchmark runner (315) and the keep-alive fix for the runner |
| Benchmark set | `seeded-defect-review-benchmark` 1.0.0, frozen 2026-12-18, checksum `sha256:ca961c7aa34dc344f45f99602113ba94fb545f96535094d2120ef983db8a1bbc` (equals the declared checksum) |
| Prompt / instructions / combined hash | `31a2a356…98f5d` / `fb25912e…65406` / `14752e42…8b23` (full values in `report.md`) |
| Date | 2026-12-19, started 05:53:51 UTC, finished 06:06:30 UTC |
| Who ran it | The owner's devbox session, as the runner user outside the agent sandbox, `CI` unset |
| Command | `pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --yes --out <dir>` |
| Model | `claude-code` / `sonnet` (the production PR-review reviewer) |
| Configuration | 21 cases × 1 model × 3 samples = 63 review calls, timeout 10 min each, offline replay through `PrReviewCommands.run`, sandbox enforced |
| Smoke run before it | One case (`edge-01`), one sample: caught |
| Cost | 4.31 USD, 63 samples reported usage |

Every sample logged "Claude Code version unknown: starting without --system-prompt-snapshot off". It did not stop any review.

## Files

- `report.md`, `result.json`: the runner's own report and the full per-sample data.
- `run.log`: the console output of the run.
- `samples/claude-code-sonnet/<case>/<n>/`: `run-result.json`, `classification.json` and `final.txt` for each of the 63 samples. `events.jsonl`, `transcript.jsonl` and `start.json` were left out: they are bulky model transcripts (7 MB in total) and the review found no need for them. They stay with the run on the devbox.
- `staged/staged.json` and `staged/<opaque>.refs.txt`: each case's staged commits, plus `for-each-ref` of its `host.git` and clone and the clone's status after the run.
- `integrity.md`, `triage.md`, `summary.md`: the checks, the triage and the conclusion.

The raw run folder (with the omitted files) stays on the devbox under `benchmarks/review-defects/results/full-20261219T055350Z`; that folder is not in git.

## Limits of this run

- No run before the hardening exists, so there is no baseline comparison (see `summary.md`).
- The refs were captured after the run only. The worktree state before the run was not recorded; the check is that the end state equals what staging creates.
