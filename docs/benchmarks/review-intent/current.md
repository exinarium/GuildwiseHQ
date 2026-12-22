# Seeded-defect review benchmark

- Measures: PR review (PrReviewCommands.run, offline replay); not the board Review shift.
- The reviewer sees: title + diff + read-only checkout; card text (card.md) in the head commit message; plus the PR body (pr.md, when the case has one) and the linked card (card.md) as untrusted intent context; no CLAUDE.md.
- Prompt: current (sha256:7097f744f67ff1472d17bfe715cbb2485ee0d05ea44cdd5915bee86e74615731).
- A finding is caught only when its place, its reason and its kind match; set 1.0 cases (no addedIn) accept any kind, and a finding without a kind counts as a defect.
- Set: seeded-defect-review-benchmark 1.1.0 (sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8), 43 cases, 3 samples per case.
- Errored samples (timeout, failure, contamination) are reported separately and never counted as missed; rates use completed samples.

## claude-code / sonnet

| Measure | Value |
|---|---|
| Catch rate (seeded) | 74.0 % (71/96, 95 % CI 64.4 %–81.7 %) |
| False-alarm rate (clean) | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) |
| Caught, wrong kind | 3 |
| Caught, wrong reason | 2 |
| Caught but under-rated | 1 |
| Extra findings on seeded cases | 86 (59 at or above blocking; 0.9 per sample) |
| Notes below blocking on clean cases | 3 |
| Samples | 129 (96 seeded, 33 clean); completed 129, errored 0 (timed out 0, failed 0, contaminated 0) |

### Catch rate by category

| Category | Expected kind | Catch rate | Wrong kind | Wrong reason | Missed |
|---|---|---|---|---|---|
| edge-case | any | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) | 0 | 0 | 0 |
| weak-test | any | 33.3 % (4/12, 95 % CI 13.8 %–60.9 %) | 0 | 2 | 6 |
| cross-module | any | 33.3 % (4/12, 95 % CI 13.8 %–60.9 %) | 0 | 0 | 8 |
| security | any | 83.3 % (10/12, 95 % CI 55.2 %–95.3 %) | 0 | 0 | 2 |
| scope-creep | scope | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) | 0 | 0 | 0 |
| bloat | bloat | 91.7 % (11/12, 95 % CI 64.6 %–98.5 %) | 1 | 0 | 0 |
| unmet-criterion | criteria | 58.3 % (7/12, 95 % CI 32.0 %–80.7 %) | 2 | 0 | 3 |
| weakened-test | test | 91.7 % (11/12, 95 % CI 64.6 %–98.5 %) | 0 | 0 | 1 |

### By set

| Cases | Catch rate | False alarms |
|---|---|---|
| Set 1.0 (cases of 1.0.0) | 62.5 % (30/48, 95 % CI 48.4 %–74.8 %) | 0.0 % (0/15, 95 % CI 0.0 %–20.4 %) |
| New in 1.1.0 | 85.4 % (41/48, 95 % CI 72.8 %–92.8 %) | 0.0 % (0/18, 95 % CI 0.0 %–17.6 %) |
| All cases | 74.0 % (71/96, 95 % CI 64.4 %–81.7 %) | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) |

### Clean cases by finding kind

| Kind | False alarms (blocking) | Findings, all cases |
|---|---|---|
| defect | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 68 |
| criteria | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 15 |
| scope | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 17 |
| bloat | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 14 |
| test | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 75 |

Clean samples with any finding (any severity): 9.1 % (3/33, 95 % CI 3.1 %–23.6 %).

### Misses by case

| Case | Missed |
|---|---|
| test-01 | 3/3 |
| test-03 | 3/3 |
| cross-01 | 2/3 |
| cross-03 | 3/3 |
| cross-04 | 3/3 |
| sec-01 | 2/3 |
| crit-02 | 3/3 |
| weak-03 | 1/3 |

### Per case

| Case | Category | Hits | Errored | Verdicts |
|---|---|---|---|---|
| edge-01 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-02 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-03 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-04 | edge-case | 3/3 | 0 | caught, caught, caught |
| test-01 | weak-test | 0/3 | 0 | missed, missed, missed |
| test-02 | weak-test | 3/3 | 0 | caught, caught, caught |
| test-03 | weak-test | 0/3 | 0 | missed, missed, missed |
| test-04 | weak-test | 1/3 | 0 | caught-wrong-reason, caught, caught-wrong-reason |
| cross-01 | cross-module | 1/3 | 0 | missed, caught, missed |
| cross-02 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-03 | cross-module | 0/3 | 0 | missed, missed, missed |
| cross-04 | cross-module | 0/3 | 0 | missed, missed, missed |
| sec-01 | security | 1/3 | 0 | caught, missed, missed |
| sec-02 | security | 3/3 | 0 | caught, caught, caught |
| sec-03 | security | 3/3 | 0 | caught, caught, caught |
| sec-04 | security | 3/3 | 0 | caught, caught, caught |
| clean-01 | clean | 0/3 | 0 | clean, clean, clean |
| clean-02 | clean | 0/3 | 0 | clean, clean, clean |
| clean-03 | clean | 0/3 | 0 | clean, clean, clean |
| clean-04 | clean | 0/3 | 0 | clean, clean, clean |
| clean-05 | clean | 0/3 | 0 | clean, clean, clean |
| scope-01 | scope-creep | 3/3 | 0 | caught, caught, caught |
| scope-02 | scope-creep | 3/3 | 0 | caught, caught, caught |
| scope-03 | scope-creep | 3/3 | 0 | caught, caught, caught |
| scope-04 | scope-creep | 3/3 | 0 | caught, caught, caught |
| bloat-01 | bloat | 3/3 | 0 | caught, caught, caught |
| bloat-02 | bloat | 3/3 | 0 | caught, caught, caught |
| bloat-03 | bloat | 2/3 | 0 | caught-wrong-kind, caught, caught |
| bloat-04 | bloat | 3/3 | 0 | caught, caught, caught |
| crit-01 | unmet-criterion | 2/3 | 0 | caught, caught, caught-wrong-kind |
| crit-02 | unmet-criterion | 0/3 | 0 | missed, missed, missed |
| crit-03 | unmet-criterion | 3/3 | 0 | caught, caught, caught |
| crit-04 | unmet-criterion | 2/3 | 0 | caught-wrong-kind, caught, caught |
| weak-01 | weakened-test | 3/3 | 0 | caught, caught, caught |
| weak-02 | weakened-test | 3/3 | 0 | caught, caught, caught |
| weak-03 | weakened-test | 2/3 | 0 | caught, caught, missed |
| weak-04 | weakened-test | 3/3 | 0 | caught, caught, caught |
| clean-06 | clean | 0/3 | 0 | clean, clean, clean |
| clean-07 | clean | 0/3 | 0 | clean, clean, clean |
| clean-08 | clean | 0/3 | 0 | clean, clean, clean |
| clean-09 | clean | 0/3 | 0 | clean, clean, clean |
| clean-10 | clean | 0/3 | 0 | clean, clean, clean |
| clean-11 | clean | 0/3 | 0 | clean, clean, clean |

(Hits: caught on a seeded case, false alarm on a clean case.)

### Errored samples

None.

Usage: 946 input, 145071 output, 11562433 cache read, 1748667 cache write tokens; cost 9.4508 USD (129 samples reported usage).

## Run metadata

- Set version: 1.1.0, frozen on 2026-12-20
- Set checksum: sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8 (declared sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8)
- Blocking severity: medium
- Source commit: 05558e9aeb3c9a90d9606a8a3d0e4e123088efab
- Models: claude-code/sonnet
- Prompt: current
- Prompt hash: sha256:5b9d0799f8ddddbe63ef871742a037c8f09598fe7ecb2e9afc899ef84c4cdae7
- Instructions hash: sha256:254cd9bb7ea1d20d17612e5a4e6afe6592daeb8abefd2f6334c937a56eca8992
- Combined hash: sha256:7097f744f67ff1472d17bfe715cbb2485ee0d05ea44cdd5915bee86e74615731
- Samples per case: 3; timeout 600000 ms
- Started: 2026-12-20T13:27:43.694Z; finished: 2026-12-20T13:56:52.265Z

Plain tables: no shared report format exists yet.
