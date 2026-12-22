# Seeded-defect benchmark run, card Review stage (GWP-409)

What was run, and how.

| Item | Value |
|---|---|
| Source commit | `fac326e365a60b08904d7bb8806ee2111aa09e64` (the card-review target, rebuilt onto development; `dirty: false` in `result.json`) |
| Benchmark set | `seeded-defect-review-benchmark` 1.0.1, frozen 2026-12-20, checksum `sha256:7bbc2f05a67007cf8868c8461fe57410beec1e14d5b18a09a3e45f9f36884222` (equals the declared checksum; the set was not changed) |
| Prompt / instructions / combined hash | `sha256:81c3cd1b…c625c` / `sha256:d1be5a98…fc386` / `sha256:4a15694c…60d62` (full values in `report.md`; the smoke run has the same combined hash) |
| Date | 2026-12-20, started 12:03:38 UTC, finished 12:49:32 UTC |
| Who ran it | The machine owner, in their own terminal session as the runner user, outside the agent sandbox, `CI` unset, from a separate copy of the source at that commit |
| Commands | smoke: `pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --target card-review --model opus --samples 1 --cases edge-01 --yes`; full: the same with `--samples 3` and no `--cases` |
| Model | `claude-code` / `opus`, effort from the reviewer role |
| Configuration | 21 cases × 1 model × 3 samples = 63 card Review shifts, time limit 60 min each (the Review stage limit), sandbox enforced, reviewer role permissions |
| Smoke run before it | `edge-01`, one sample: caught (`smoke/`, run folder `card-smoke-20261220T120152Z`), 0.28 USD |
| Cost | 20.52 USD, 63 samples reported usage |

## Files

- `report.md`, `result.json`: the runner's own report and the full per-sample data.
- `smoke/report.md`, `smoke/result.json`: the smoke run.
- `samples/claude-code-opus/<case>/<n>/`: `run-result.json`, `classification.json`, `findings.json` (the findings the
  verdict was turned into), `report.json` (the `aom review` report), `final.txt` and `texts.json` (hashes of the
  instructions and prompt) for each of the 63 samples; `brief.json` and `prompt.md` for sample 1 of each case (the
  same for every sample of a case apart from the run id and time). Left out: `events.jsonl` (bulky transcripts with
  machine paths) and `instructions.md` (the same text in every sample; its hash is in `texts.json`).

The raw run folders (with the omitted files) stay on the devbox under
`benchmarks/review-defects/results/card-full-20261220T120337Z` and `card-smoke-20261220T120152Z`; they are not in git.

## Limits of this run

- During the run the per-sample checkouts were created in the runner's live `worktrees/` folder, which made the
  worktree guard raise an alert. The checkouts now go to a folder of the benchmark's own (`review-checkouts/`). The
  folder path is in neither the prompt nor the instructions (the reviewer sees it only as its working folder), so the
  fingerprint does not change; a rerun would show whether the new folder name changes anything else.
- No Opus run of the PR-review target was made; see `summary.md` for what the comparison can and cannot say.
