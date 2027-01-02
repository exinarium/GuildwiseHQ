# Review benchmark re-measure after GWP-437: summary

One combined measurement of the PR-review path on `development` at `081e77a821deedbb63aa63dfeae4b10fbe2786f9`, after
GWP-437 (`142be6705`), the benchmark tooling series, GWP-450 and the reviewer shell fix. Set 1.1.0, which contains
set 1.0.1 byte-identical: one full run of the old prompt and one of the current prompt, Sonnet, 3 samples per case
(129 calls each), run by the owner on 2026-12-23 ([run.md](run.md)). Details: [report.md](report.md),
[integrity.md](integrity.md); targets fixed before the run: [targets.md](targets.md).

## Result

| Measure | Old prompt | Current prompt |
|---|---|---|
| Catch rate, set 1.0.1 | 72.9 % (35/48, CI 59.0–83.4) | 100.0 % (47/47, CI 92.4–100) |
| False alarms, set 1.0.1 | 20.0 % (3/15, CI 7.0–45.2) | 0.0 % (0/15, CI 0.0–20.4) |
| Catch rate, set 1.1 | 36.5 % (35/96, CI 27.5–46.4) | 96.8 % (92/95, CI 91.1–98.9) |
| False alarms, set 1.1 | 9.1 % (3/33, CI 3.1–23.6) | 0.0 % (0/33, CI 0.0–10.4) |

Per category (catch rate, Wilson 95 % CI):

| Category | Set | Old prompt | Current prompt |
|---|---|---|---|
| edge-case | 1.0.1 | 91.7 % (11/12, 64.6–98.5) | 100.0 % (12/12, 75.7–100) |
| weak-test | 1.0.1 | 25.0 % (3/12, 8.9–53.2) | 100.0 % (12/12, 75.7–100) |
| cross-module | 1.0.1 | 75.0 % (9/12, 46.8–91.1) | 100.0 % (12/12, 75.7–100) |
| security | 1.0.1 | 100.0 % (12/12, 75.7–100) | 100.0 % (11/11, 74.1–100), 1 errored |
| scope-creep | 1.1 | 0.0 % (0/12, 0–24.3) | 100.0 % (12/12, 75.7–100) |
| bloat | 1.1 | 0.0 % (0/12, 0–24.3) | 75.0 % (9/12, 46.8–91.1); 12/12 with the corrected `bloat-01` window |
| unmet-criterion | 1.1 | 0.0 % (0/12, 0–24.3) | 100.0 % (12/12, 75.7–100) |
| weakened-test | 1.1 | 0.0 % (0/12, 0–24.3) | 100.0 % (12/12, 75.7–100) |
| clean (false alarms) | 1.0.1 / 1.1-new | 20.0 % (3/15) / 0.0 % (0/18) | 0.0 % (0/15) / 0.0 % (0/18) |

The full prompt comparison with Δ intervals is in [compare.md](compare.md).

## The 15 follow-up items

| # | Card | Follow-up item | Target (PASS when) | Measured | Result |
|---|---|---|---|---|---|
| 1 | GWP-315 | Repeat run within 15 pp, or variance stated | Old prompt now vs GWP-393 old prompt: catch rate and false alarms each within 15 pp | Catch 33.7 % → 36.5 % (+2.8 pp, CI −10.7 to +16.0); false alarms 6.1 % → 9.1 % (+3.0 pp, CI −11.8 to +18.2); `exceedsThreshold: false` ([repro-baseline.md](repro-baseline.md)) | PASS |
| 2 | GWP-315 | A real full run recorded end to end | Both full runs with result.json; 129/129 recorded; errored ≤ 3 per run, listed; no early exit | Old 129/129 completed, 0 errored; current 129/129 recorded, 128 completed, 1 errored (`sec-04` #2, `bad_output`, listed in [run.md](run.md)); no early exit | PASS |
| 3 | GWP-392 | Set 1.0 not worse than GWP-319 (AC8) | Current, each set-1.0 category vs GWP-319: no `significantlyLower` | edge 100 → 100 %, weak-test 33.3 → 100 %, cross-module 66.7 → 100 %, security 100 → 100 %; none lower ([compare-vs-319.md](compare-vs-319.md), forced: set 1.0.0 vs 1.1.0, same 21 cases) | PASS |
| 4 | GWP-392 | Set 1.0 false alarms not above GWP-319 (AC8) | Lower bound of (current − GWP-319) false-alarm interval ≤ 0 | 6.7 % (1/15) → 0.0 % (0/15), Δ −6.7 pp (CI −29.8 to +5.1) | PASS |
| 5 | GWP-393 | scope-creep ≥ 70 % | Current scope-creep ≥ 70 % | 100.0 % (12/12, CI 75.7–100) | PASS |
| 6 | GWP-393 | bloat ≥ 70 % | Current bloat ≥ 70 % | 75.0 % (9/12, CI 46.8–91.1); the 3 misses are the `bloat-01` window artefact (12/12 with a corrected window) | PASS |
| 7 | GWP-393 / GWP-437 AC4 | unmet-criterion ≥ 70 % (GWP-393 AC5, deferred FAIL) | Current unmet-criterion ≥ 70 % (≥ 9/12) | 100.0 % (12/12, CI 75.7–100); GWP-393 had 58.3 % | PASS |
| 8 | GWP-393 | weakened-test ≥ 70 % | Current weakened-test ≥ 70 % | 100.0 % (12/12, CI 75.7–100) | PASS |
| 9 | GWP-393 | Clean false alarms ≤ 10 % | Current, all 33 clean samples ≤ 10 % | 0.0 % (0/33, CI 0.0–10.4) | PASS |
| 10 | GWP-393 | No set 1.0 category significantly lower than the old prompt | No set-1.0 category `significantlyLower` in the prompt comparison; each `lower` named | None lower: edge +8.3, weak-test +75.0, cross-module +25.0, security 0.0 pp; set 1.0.1 +27.1 pp (CI +14.1 to +41.0) ([compare.md](compare.md)) | PASS |
| 11 | GWP-437 AC5 | No `crit-02` diff-position misses; no unmet-criterion miss with kind `defect` | Both counts 0 in the current run | `crit-02` 3/3 at `cart.ts:38` (new-file line, `anchored: true`, kind `criteria`); unmet-criterion has 0 misses and 0 wrong kind | PASS |
| 12 | GWP-437 AC6 | No regression vs GWP-393 current (74.0 %, 0.0 %) | No category or subset `significantlyLower`; overall false alarms not significantly higher | Catch 74.0 % → 96.8 % (+22.8 pp, CI +13.2 to +32.7); false alarms 0.0 % → 0.0 %; only bloat lower (−16.7 pp, CI −45.7 to +14.8, not significant, `bloat-01` artefact) ([compare-vs-393.md](compare-vs-393.md)) | PASS |
| 13 | GWP-437 AC3/AC7 | Diff-file line numbers gone; baseline unchanged | No diff-file line numbers in the current run; baseline hash `sha256:14752e42…8b23`, current hash ≠ `sha256:7097f744…5731` | 0 reviewer findings on diff-file positions (the 10 `anchored: false` findings are callers in files outside the diff); baseline `sha256:14752e42…8b23`, current `sha256:f387ce50…8862` | PASS |
| 14 | GWP-451 AC2–4 | **Re-measure review benchmark set 1.0.1 after GWP-437 merges (GWP-451 AC2-4)** | Current security = every completed sample caught; no `sec-01` finding on `handlers.ts` 34/36 with `anchored: false`; no set-1.0 category significantly lower than the before run; before/after linked | Set 1.0.1 re-measured at `081e77a82`, after GWP-437 (`142be6705`): **PASS**. Security 11/11 completed samples (1 errored, `sec-04` #2), `sec-01` 3/3 at `handlers.ts:77`/`79`, `anchored: true`. Set 1.0.1 62.5 % → 100.0 % vs GWP-393 current (before folder `review-intent-20261220T125851Z`, after `review-remeasure-20261223T134730Z`, comparison [compare-vs-393.md](compare-vs-393.md)). Run A folder no longer exists: committed GWP-451 numbers used (security 9/11, `sec-01` 1/3 → 11/11, 3/3) | PASS |
| 15 | GWP-451 follow-up | cross-module with a working reviewer shell | 0 Bash calls failing with "Read-only file system" in both runs; `cross-01` per sample; cross-module read against that count | The `node_modules` failure is gone (GWP-393: about 90 calls per run), but 13 (old) and 18 (current) Bash calls still fail with `bwrap: Can't create file at …/checkout/.git/info/exclude: Read-only file system`, in 9 and 13 of 129 samples, all 3 current `cross-01` samples among them. `cross-01` 3/3 under both prompts; cross-module 12/12 current, 9/12 old (reviewer falls back to reading files) | FAIL |

Score: 14 PASS, 1 FAIL (row 15).

## Is the GWP-451 security catch-rate drop resolved?

**Yes.** Row 14 passes, and no `sec-01` sample shows a diff-file position: all three current samples report the
missing shop-membership check at `src/api/handlers.ts:77` (anchored) and the unvalidated `month`/`shopId` at line
79. Security is 11/11 on the current prompt (one sample errored, not missed) against 9/11 in run A and 10/12 in
GWP-393 current. `cross-01` is 3/3 per sample under both prompts (before: 1/3).

Per-sample tables for `sec-01`, `cross-01` and `crit-02` are in [report.md](report.md); the sample files are under
`samples/`.

## Real losses

**No real loss: no card filed.** No category or subset is `significantlyLower` against the old prompt, GWP-393
current or GWP-319, and no false-alarm rate is significantly higher.

The one case that fell in every sample, `bloat-01` (GWP-393 current 3/3 → 0/3), is a matching artefact, not a loss:
the reviewer reports the right finding with kind `bloat` at the correct new-file line `receipt.ts:11`, but the set's
match window (16–23) is in diff-file line numbers, which GWP-393's reviewer used to hit by reporting the diff position
16. Miss class: off window.

Follow-ups proposed on the backlog (not losses, nothing changed in this card):

- "Benchmark set: bloat-01 match window uses diff-file line numbers (receipt.ts 16-23 should be 11-18) (GWP-510)":
  a set fix (new set version).
- "Reviewer shell: bwrap cannot create .git/info/exclude in the read-only review checkout (GWP-510)": the
  environment defect behind row 15.

## Pointers to earlier reports

- GWP-393 (set 1.1, before GWP-437): [../../review-intent/report.md](../../review-intent/report.md)
- GWP-319 (set 1.0.0): [../../review-hardening/GWP-319/summary.md](../../review-hardening/GWP-319/summary.md)
