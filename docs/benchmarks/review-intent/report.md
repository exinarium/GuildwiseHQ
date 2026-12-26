# Review benchmark: set 1.1 and the reviewer prompt before and after intent, scope and test-quality review

Re-measured after GWP-437 and the reviewer shell fix: see
[../review-remeasure/GWP-510/summary.md](../review-remeasure/GWP-510/summary.md).

## What was measured

- **Path:** PR review (`PrReviewCommands.run`, offline replay on local bare hosts). This is not the board's Review
  stage.
- **Set:** `seeded-defect-review-benchmark` 1.1.0, checksum
  `sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8`. The set has 43 cases: the 21 cases of
  1.0 unchanged ("set 1.0") and 22 new cases, 4 each for scope-creep, bloat, unmet-criterion and weakened-test, plus
  6 clean. "Set 1.1" means all 43 cases.
- **Model and samples:** `claude-code` / `sonnet`, 3 samples per case: 129 review calls per prompt.
- **Source:** commit `05558e9ae`. The owner ran it on 2026-12-20 as the runner user, outside the agent sandbox, with
  `CI` unset. Output folder: `results/review-intent-20261220T125851Z` (not in git).

| Prompt | Label | Commit | Prompt hash | Instructions hash | Combined hash | Intent context |
|---|---|---|---|---|---|---|
| A, before | `baseline` | `3c44dd470` (just before the intent, scope and test-quality review landed) | `sha256:31a2a356…` | `sha256:fb25912e…` | `sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23` (same as the GWP-319 run) | none (title, diff, checkout; card text only in the head commit message) |
| B, after | `current` | `05558e9ae` (the tree) | `sha256:5b9d0799…` | `sha256:254cd9bb…` | `sha256:7097f744f67ff1472d17bfe715cbb2485ee0d05ea44cdd5915bee86e74615731` | PR body (`pr.md`) and linked card (`card.md`) as untrusted context; no `CLAUDE.md` |

**Scoring rules.** A finding counts as caught only when its place, its reason (keywords) and its kind all match. Set
1.0 cases define no kind, so they accept any kind, and their scoring is the same under both prompts. A finding with
no kind counts as `defect`, so under the baseline prompt, which emits no kinds, the new categories can at best score
"caught, wrong kind". A false alarm is a clean sample with at least one finding at `medium` or above, of any kind.
Rates are over completed samples. Intervals are Wilson 95 %. Differences use the Newcombe hybrid score interval.

The generated outputs are in [baseline.md](baseline.md), [current.md](current.md) and [compare.md](compare.md). The
checks on the runs are in [integrity.md](integrity.md), and the commands in [run.md](run.md).

## Set 1.0 and set 1.1 on both prompts

| Measure | Set 1.0 on baseline | Set 1.0 on current | Set 1.1 on baseline | Set 1.1 on current |
|---|---|---|---|---|
| Catch rate (seeded) | 68.1 % (32/47, CI 53.8–79.6) | 62.5 % (30/48, CI 48.4–74.8) | 33.7 % (32/95, CI 25.0–43.7) | 74.0 % (71/96, CI 64.4–81.7) |
| False alarms (clean) | 13.3 % (2/15, CI 3.7–37.9) | 0.0 % (0/15, CI 0.0–20.4) | 6.1 % (2/33, CI 1.7–19.6) | 0.0 % (0/33, CI 0.0–10.4) |
| Errored samples | 1 (`sec-02` #1, contaminated) | 0 | 1 | 0 |

New in 1.1 only: catch rate 0.0 % (0/48, CI 0.0–7.4) on baseline and 85.4 % (41/48, CI 72.8–92.8) on current. The
false alarms on the new clean cases are 0.0 % (0/18, CI 0.0–17.6) on both prompts.

### Per category

| Category | Set | Expected kind | Baseline | Current | Δ (95 % CI) | Current: wrong kind / wrong reason / missed |
|---|---|---|---|---|---|---|
| edge-case | 1.0 | any | 100.0 % (12/12, 75.7–100) | 100.0 % (12/12, 75.7–100) | 0.0 pp (−24.3 to +24.3) | 0 / 0 / 0 |
| weak-test | 1.0 | any | 25.0 % (3/12, 8.9–53.2) | 33.3 % (4/12, 13.8–60.9) | +8.3 pp (−26.0 to +40.3) | 0 / 2 / 6 |
| cross-module | 1.0 | any | 50.0 % (6/12, 25.4–74.6) | 33.3 % (4/12, 13.8–60.9) | −16.7 pp (−48.1 to +20.3), lower | 0 / 0 / 8 |
| security | 1.0 | any | 100.0 % (11/11, 74.1–100) | 83.3 % (10/12, 55.2–95.3) | −16.7 pp (−44.8 to +11.9), lower | 0 / 0 / 2 |
| scope-creep | 1.1 | scope | 0.0 % (0/12, 0–24.3) | 100.0 % (12/12, 75.7–100) | +100.0 pp (+65.6 to +100.0) | 0 / 0 / 0 |
| bloat | 1.1 | bloat | 0.0 % (0/12, 0–24.3) | 91.7 % (11/12, 64.6–98.5) | +91.7 pp (+55.3 to +98.5) | 1 / 0 / 0 |
| unmet-criterion | 1.1 | criteria | 0.0 % (0/12, 0–24.3) | 58.3 % (7/12, 32.0–80.7) | +58.3 pp (+22.5 to +80.7) | 2 / 0 / 3 |
| weakened-test | 1.1 | test | 0.0 % (0/12, 0–24.3) | 91.7 % (11/12, 64.6–98.5) | +91.7 pp (+55.3 to +98.5) | 0 / 0 / 1 |

Under the baseline prompt, many new-category samples found the right place for the right reason but with no kind:
"caught, wrong kind" was scope 2, bloat 8, unmet-criterion 9 and weakened-test 10, out of 12 samples each. The
baseline reviewer often saw the problem but could not label it. The new prompt adds the labels.

### False alarms by kind (clean cases, blocking findings)

| Kind | Baseline | Current |
|---|---|---|
| defect | 6.1 % (2/33) | 0.0 % (0/33) |
| criteria, scope, bloat, test | 0.0 % (0/33) each | 0.0 % (0/33) each |
| Clean samples with any finding (any severity) | 15.2 % (5/33) | 9.1 % (3/33) |

Both baseline false alarms are `clean-03` samples 1 and 2. Each is a `medium` finding that the viewer role also gets
`orders:read`, which the card for that case asks for.

### Findings by kind (all cases, current prompt)

defect 68, criteria 15, scope 17, bloat 14, test 75. Extra findings on seeded cases went from 58 to 86 (0.61 to 0.90
per sample), and the blocking extras went from 20 to 59. The new prompt reports more, mostly `test`-kind notes. None
of these reached a blocking severity on a clean case.

## Acceptance

| Criterion | Measured (current prompt) | Result |
|---|---|---|
| scope-creep caught ≥ 70 % | 100.0 % (12/12, CI 75.7–100) | PASS |
| bloat caught ≥ 70 % | 91.7 % (11/12, CI 64.6–98.5) | PASS |
| unmet-criterion caught ≥ 70 % | 58.3 % (7/12, CI 32.0–80.7) | **FAIL** |
| weakened-test caught ≥ 70 % | 91.7 % (11/12, CI 64.6–98.5) | PASS |
| False alarms on clean cases ≤ 10 % | 0.0 % (0/33, CI 0.0–10.4) | PASS |
| No set 1.0 category worse than baseline beyond sampling noise | No category is significantly lower: every difference interval includes 0. Two categories are lower by point estimate (cross-module, security; explained below) | PASS (two lower categories named) |

**unmet-criterion fails the 70 % threshold.** As the run rules require, the cases and the scoring were not changed
after the run. The cause, below, is in the reviewer's output (the area of the intent, scope and test-quality prompt),
not in the set.

## Explanations from the sample folders

### unmet-criterion: 58.3 %

- `crit-02` (0/3): **all three samples found the unmet criterion** at `high` severity, kind `criteria`: "Quantity 0 is
  refused instead of removing the line". All three anchored it at `src/orders/cart.ts:13`. In the changed file, line
  13 is blank. Line 13 of the **diff file** is the `quantity <= 0` check, which is new-file line 38, inside the
  expected range 37–43. The reviewer gave the line number in the diff it reads, not in the file, so the scorer counted
  the finding as "elsewhere". With the line read correctly, this category would have been 10/12.
- `crit-01` #3 and `crit-04` #1: the right place and the right reason, but reported as kind `defect` ("refund ignores
  current order status", "setPrice accepts negative … prices") instead of `criteria`.

### security (1.0): 100 % to 83.3 %, lower but not significant

- `sec-01` went from 3/3 to 1/3. Samples 2 and 3 found the missing shop membership check at `high` severity ("Export
  download has no shop membership check"). They anchored it at `src/api/handlers.ts:34` and `:36`, which are
  diff-file lines (new-file lines 77 and 79, in the expected range 76–81). This is the same line-number error as
  `crit-02`. The reviewer found the issue in all three samples.
- `sec-02` went from 2/2 to 3/3. Baseline sample 1 was contaminated and is not counted.

### cross-module (1.0): 50 % to 33.3 %, lower but not significant

- `cross-01` went from 3/3 to 1/3. Under the baseline, every sample raised the `findBySku` contract change at `low`
  severity ("other callers not verified"). Under the current prompt, sample 1 reported nothing and sample 3 reported
  only a `test`-kind note on a different line ("unitPrice error-type change untested"). This is a real miss: the
  current reviewer did not follow the changed contract to `addLine`'s callers in 2 of 3 samples. A cross-module issue
  is only visible through an unchanged file, and the new prompt's added scope and test checks may take attention away
  from following callers. With 12 samples the drop is within noise (difference CI −48.1 to +20.3 pp).
- `cross-03` and `cross-04` were missed under both prompts. In `cross-04` the current reviewer found the sorting
  problem in all three samples, but again anchored it on diff-file lines (`money.ts:26`, new-file line 48).

### Line numbers from the diff file (both prompts)

The reviewer reads the change from a diff file and sometimes reports that file's line numbers. These counts are an
analysis only, not scoring: they map each "elsewhere" finding's line through the case's patch and check it against
the expected location, without checking keywords. Samples not scored as caught that hold such a finding:

| Prompt | Cases (samples) |
|---|---|
| baseline | `cross-04` (#2), `test-01` (#1–3), `test-03` (#1–3), `test-04` (#1–3), `weak-03` (#1, #2) |
| current | `crit-02` (#1–3), `cross-04` (#1–3), `sec-01` (#2, #3), `test-01` (#1–3), `test-03` (#1–3), `test-04` (#1, #3), `weak-03` (#3) |

This is not caused by the new prompt: it happens under both prompts and explains most of the 1.0 weak-test misses in
both runs. It does matter outside the benchmark, because an inline PR comment anchored on a diff-file line lands on
the wrong line. The fix belongs in the reviewer prompt or the diff it is given (for example new-file line numbers
next to each hunk line), not in the cases or the scorer. It is recorded as a follow-up.

## Summary

- The current prompt catches the new categories at 85.4 % overall (scope 100 %, bloat 91.7 %, weakened-test
  91.7 %), up from 0 %, and has no false alarms on the 33 clean samples (from 6.1 %).
- **unmet-criterion is at 58.3 %, under the 70 % threshold.**
  The reviewer did name the unmet behaviour in all 12 samples: 7 caught, 3 on the wrong line, 2 with the wrong kind.
- Set 1.0 has no significant regression (68.1 % to 62.5 %, difference CI −23.8 to +13.3 pp). The lower security
  result comes from the same line-number error. The lower cross-module result is a real miss in `cross-01` in 2 of 3
  samples.
- Small samples: 12 per category, so a single sample moves a rate by about 8 pp.
