# Review benchmark re-measure: the 15 follow-up targets (fixed before the run)

This table is written and committed **before** any model call of the re-measure, so the targets cannot move once the
numbers are known. The "Measured" and "Result" columns stay empty here; `summary.md` repeats the table with them filled
in from the run.

The items are the open benchmark follow-ups of GWP-315, GWP-392, GWP-393, GWP-437 and GWP-451, rebuilt from the
acceptance criteria and recommendations of those cards. If a backlog item is worded differently, it maps to the row
with the same target.

## How the numbers are read

- **Set 1.0.1** is the subset named `1.0.0` in the tool output: the 21 cases of set 1.0 without `addedIn`, scored with
  the 1.0.1 keywords. **Set 1.1** is all 43 cases of set 1.1.0. One full run per prompt covers both.
- **Noise:** a difference counts as a loss only when `significantlyLower` is true (the whole 95 % interval of the
  difference is below 0). The ≥ 70 % and ≤ 10 % thresholds use the point estimate, with the Wilson 95 % CI shown next
  to it.
- **False alarms:** lower is better. A false-alarm regression is "significantly higher": the lower bound of the
  difference interval (`ci95[0]`) is above 0.
- **References:** GWP-319 (`docs/benchmarks/review-hardening/GWP-319/result.json`, set 1.0.0, baseline prompt),
  GWP-393 baseline and current (set 1.1.0, `docs/benchmarks/review-intent/`), run A (GWP-451 "before", current prompt
  before GWP-437). Where an earlier result.json is no longer available, the committed numbers are used and the report
  says so.

## Table T

| # | Card | Follow-up item | Target (PASS when) | Read from | Measured | Result |
|---|---|---|---|---|---|---|
| 1 | GWP-315 | Repeat run within 15 pp, or variance stated | Old prompt now vs the GWP-393 old-prompt run: overall catch rate and false alarms each within 15 pp (`exceedsThreshold` false). If over, the variance is stated and explained (shell fix): still a PASS with the note, as the AC allows | `repro-baseline.md` | | |
| 2 | GWP-315 | A real full run recorded end to end | Both full runs finish with result.json; 129/129 samples recorded per prompt; errored ≤ 3 per run, each listed by case and sample; no early exit | `run.md`, `integrity.md` | | |
| 3 | GWP-392 | Set 1.0 not worse than GWP-319 (AC8) | Current prompt, each set-1.0 category vs GWP-319 (edge 12/12, weak-test 4/12, cross-module 8/12, security 11/11): no `significantlyLower` | `compare-vs-319.md` | | |
| 4 | GWP-392 | Set 1.0 false alarms not above GWP-319 (AC8) | Current, set-1.0 clean false alarms vs GWP-319 (1/15): not significantly higher (the lower bound of the false-alarm difference interval, current − GWP-319, is ≤ 0) | `compare-vs-319.md` | | |
| 5 | GWP-393 | scope-creep ≥ 70 % | Current, scope-creep ≥ 70 % | `current.md` | | |
| 6 | GWP-393 | bloat ≥ 70 % | Current, bloat ≥ 70 % | `current.md` | | |
| 7 | GWP-393 / GWP-437 AC4 | unmet-criterion ≥ 70 % (GWP-393 AC5, deferred FAIL) | Current, unmet-criterion ≥ 70 % (at least 9/12) | `current.md` | | |
| 8 | GWP-393 | weakened-test ≥ 70 % | Current, weakened-test ≥ 70 % | `current.md` | | |
| 9 | GWP-393 | Clean false alarms ≤ 10 % | Current, all 33 clean samples, ≤ 10 % | `current.md` | | |
| 10 | GWP-393 | No set 1.0 category significantly lower than the old prompt | No set-1.0 category `significantlyLower` in the prompt comparison; each `lower` one named and explained | `compare.md` | | |
| 11 | GWP-437 AC5 | No `crit-02` diff-position misses; no unmet-criterion miss with kind `defect` | Both counts 0 in the current run | per-sample tables | | |
| 12 | GWP-437 AC6 | No regression vs GWP-393 current (74.0 %, 0.0 %) | No category or subset `significantlyLower`; overall false alarms not significantly higher | `compare-vs-393.md` | | |
| 13 | GWP-437 AC3/AC7 | Diff-file line numbers gone; baseline unchanged | The "line numbers from the diff file" analysis on the current run is empty; the dry run shows baseline hash `sha256:14752e42…8b23` and a current hash different from `sha256:7097f744…5731` | `report.md`, `run.md` | | |
| 14 | GWP-451 AC2–4 | **Re-measure review benchmark set 1.0.1 after GWP-437 merges (GWP-451 AC2-4)** | Current: security = every completed sample caught (12/12), no `sec-01` finding on `handlers.ts` 34/36 with `anchored: false`; no set-1.0 category significantly lower than the before run (run A, or GWP-393 current); before/after folders and the comparison linked in `summary.md` | per-sample table, `compare-vs-run-a.md` / `compare-vs-393.md` | | |
| 15 | GWP-451 follow-up | cross-module with a working reviewer shell | 0 Bash calls failing with "Read-only file system" in all samples of both runs; `cross-01` per sample reported; the cross-module rate read against that count | `report.md` | | |

Row 14 is answered in `summary.md` in so many words: "Set 1.0.1 re-measured at `C`, after GWP-437 (`142be6705`):
PASS/FAIL". The GWP-451 security catch-rate drop counts as resolved when row 14 passes and no `sec-01` sample shows a
diff-file position.

## Miss classes

Every missed sample of `sec-01`, `cross-01`, `crit-02` and of every lower category is put in one class, from its
`final.txt` and `classification.json`:

| Class | Meaning | Counts as |
|---|---|---|
| not found | No finding about the defect | reviewer miss |
| diff position | The right finding on a diff-file line (mapped through `cases/<id>/change.patch`) | reviewer defect; after GWP-437 a GWP-437 failure, not an artefact |
| off window | The right finding on a real new-file line just outside the window | matching artefact (reported, not filed) |
| keywords | Right place, the text describes the defect, the keyword group misses | matching artefact (reported; the set stays frozen) |
| wrong kind | Right place and reason, wrong `kind` | reviewer/prompt behaviour (counts) |
| no shell | The answer says the search or Bash failed | environment (expected 0) |
| errored | Run error or contamination | not scored, listed in `run.md` |

## Real loss

A loss is real only when all three hold: (1) a category, or a case at 0/3 that was 3/3 before, is `significantlyLower`,
or the miss repeats in every sample, against the old prompt in this run or the earlier result for the same prompt;
(2) the miss classes are "not found", "diff position" or "wrong kind"; (3) it does not come from errored samples or
the shell (row 15). Each real loss gets a backlog suggestion named in `summary.md`; otherwise `summary.md` says "No
real loss: no card filed." Noise and artefacts are described in `report.md` only.
