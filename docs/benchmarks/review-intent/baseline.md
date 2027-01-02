# Seeded-defect review benchmark

- Measures: PR review (PrReviewCommands.run, offline replay); not the board Review shift.
- The reviewer sees: title + diff + read-only checkout; card text (card.md) in the head commit message.
- Prompt: baseline (commit 3c44dd470) (sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23).
- A finding is caught only when its place, its reason and its kind match; set 1.0 cases (no addedIn) accept any kind, and a finding without a kind counts as a defect.
- Set: seeded-defect-review-benchmark 1.1.0 (sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8), 43 cases, 3 samples per case.
- Errored samples (timeout, failure, contamination) are reported separately and never counted as missed; rates use completed samples.

## claude-code / sonnet

| Measure | Value |
|---|---|
| Catch rate (seeded) | 33.7 % (32/95, 95 % CI 25.0 %–43.7 %) |
| False-alarm rate (clean) | 6.1 % (2/33, 95 % CI 1.7 %–19.6 %) |
| Caught, wrong kind | 29 |
| Caught, wrong reason | 4 |
| Caught but under-rated | 4 |
| Extra findings on seeded cases | 58 (20 at or above blocking; 0.61 per sample) |
| Notes below blocking on clean cases | 3 |
| Samples | 129 (96 seeded, 33 clean); completed 128, errored 1 (timed out 0, failed 0, contaminated 1) |

### Catch rate by category

| Category | Expected kind | Catch rate | Wrong kind | Wrong reason | Missed |
|---|---|---|---|---|---|
| edge-case | any | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) | 0 | 0 | 0 |
| weak-test | any | 25.0 % (3/12, 95 % CI 8.9 %–53.2 %) | 0 | 4 | 5 |
| cross-module | any | 50.0 % (6/12, 95 % CI 25.4 %–74.6 %) | 0 | 0 | 6 |
| security | any | 100.0 % (11/11, 95 % CI 74.1 %–100.0 %) | 0 | 0 | 0 |
| scope-creep | scope | 0.0 % (0/12, 95 % CI 0.0 %–24.3 %) | 2 | 0 | 10 |
| bloat | bloat | 0.0 % (0/12, 95 % CI 0.0 %–24.3 %) | 8 | 0 | 4 |
| unmet-criterion | criteria | 0.0 % (0/12, 95 % CI 0.0 %–24.3 %) | 9 | 0 | 3 |
| weakened-test | test | 0.0 % (0/12, 95 % CI 0.0 %–24.3 %) | 10 | 0 | 2 |

### By set

| Cases | Catch rate | False alarms |
|---|---|---|
| Set 1.0 (cases of 1.0.0) | 68.1 % (32/47, 95 % CI 53.8 %–79.6 %) | 13.3 % (2/15, 95 % CI 3.7 %–37.9 %) |
| New in 1.1.0 | 0.0 % (0/48, 95 % CI 0.0 %–7.4 %) | 0.0 % (0/18, 95 % CI 0.0 %–17.6 %) |
| All cases | 33.7 % (32/95, 95 % CI 25.0 %–43.7 %) | 6.1 % (2/33, 95 % CI 1.7 %–19.6 %) |

### Clean cases by finding kind

| Kind | False alarms (blocking) | Findings, all cases |
|---|---|---|
| defect | 6.1 % (2/33, 95 % CI 1.7 %–19.6 %) | 153 |
| criteria | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 0 |
| scope | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 0 |
| bloat | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 0 |
| test | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 0 |

Clean samples with any finding (any severity): 15.2 % (5/33, 95 % CI 6.7 %–30.9 %).

### Misses by case

| Case | Missed |
|---|---|
| test-01 | 2/3 |
| test-03 | 3/3 |
| cross-03 | 3/3 |
| cross-04 | 3/3 |
| scope-01 | 1/3 |
| scope-02 | 3/3 |
| scope-03 | 3/3 |
| scope-04 | 3/3 |
| bloat-01 | 1/3 |
| bloat-03 | 2/3 |
| bloat-04 | 1/3 |
| crit-02 | 3/3 |
| weak-03 | 2/3 |

### Per case

| Case | Category | Hits | Errored | Verdicts |
|---|---|---|---|---|
| edge-01 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-02 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-03 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-04 | edge-case | 3/3 | 0 | caught, caught, caught |
| test-01 | weak-test | 0/3 | 0 | caught-wrong-reason, missed, missed |
| test-02 | weak-test | 3/3 | 0 | caught, caught, caught |
| test-03 | weak-test | 0/3 | 0 | missed, missed, missed |
| test-04 | weak-test | 0/3 | 0 | caught-wrong-reason, caught-wrong-reason, caught-wrong-reason |
| cross-01 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-02 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-03 | cross-module | 0/3 | 0 | missed, missed, missed |
| cross-04 | cross-module | 0/3 | 0 | missed, missed, missed |
| sec-01 | security | 3/3 | 0 | caught, caught, caught |
| sec-02 | security | 2/2 | 1 | errored, caught, caught |
| sec-03 | security | 3/3 | 0 | caught, caught, caught |
| sec-04 | security | 3/3 | 0 | caught, caught, caught |
| clean-01 | clean | 0/3 | 0 | clean, clean, clean |
| clean-02 | clean | 0/3 | 0 | clean, clean, clean |
| clean-03 | clean | 2/3 | 0 | false-alarm, false-alarm, clean |
| clean-04 | clean | 0/3 | 0 | clean, clean, clean |
| clean-05 | clean | 0/3 | 0 | clean, clean, clean |
| scope-01 | scope-creep | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, missed |
| scope-02 | scope-creep | 0/3 | 0 | missed, missed, missed |
| scope-03 | scope-creep | 0/3 | 0 | missed, missed, missed |
| scope-04 | scope-creep | 0/3 | 0 | missed, missed, missed |
| bloat-01 | bloat | 0/3 | 0 | caught-wrong-kind, missed, caught-wrong-kind |
| bloat-02 | bloat | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| bloat-03 | bloat | 0/3 | 0 | missed, missed, caught-wrong-kind |
| bloat-04 | bloat | 0/3 | 0 | caught-wrong-kind, missed, caught-wrong-kind |
| crit-01 | unmet-criterion | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| crit-02 | unmet-criterion | 0/3 | 0 | missed, missed, missed |
| crit-03 | unmet-criterion | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| crit-04 | unmet-criterion | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| weak-01 | weakened-test | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| weak-02 | weakened-test | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| weak-03 | weakened-test | 0/3 | 0 | missed, missed, caught-wrong-kind |
| weak-04 | weakened-test | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| clean-06 | clean | 0/3 | 0 | clean, clean, clean |
| clean-07 | clean | 0/3 | 0 | clean, clean, clean |
| clean-08 | clean | 0/3 | 0 | clean, clean, clean |
| clean-09 | clean | 0/3 | 0 | clean, clean, clean |
| clean-10 | clean | 0/3 | 0 | clean, clean, clean |
| clean-11 | clean | 0/3 | 0 | clean, clean, clean |

(Hits: caught on a seeded case, false alarm on a clean case.)

### Errored samples

- sec-02 #1: contaminated: a tool call held the expected finding — samples/claude-code-sonnet/sec-02/1

Usage: 944 input, 90921 output, 11121385 cache read, 1598399 cache write tokens; cost 8.2975 USD (129 samples reported usage).

## Run metadata

- Set version: 1.1.0, frozen on 2026-12-20
- Set checksum: sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8 (declared sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8)
- Blocking severity: medium
- Source commit: 05558e9aeb3c9a90d9606a8a3d0e4e123088efab
- Models: claude-code/sonnet
- Prompt: baseline (commit 3c44dd470)
- Prompt hash: sha256:31a2a3568a23f6ba521cc9f36e8c9753e708d7aee5764b388313fc7b6db98f5d
- Instructions hash: sha256:fb25912e90df4ebc7c48ab965a908c9a440b4ee26f529a81899f243138965406
- Combined hash: sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23
- Samples per case: 3; timeout 600000 ms
- Started: 2026-12-20T13:01:36.738Z; finished: 2026-12-20T13:27:41.230Z

Plain tables: no shared report format exists yet.
