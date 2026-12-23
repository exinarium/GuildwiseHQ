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
| Catch rate (seeded) | 36.5 % (35/96, 95 % CI 27.5 %–46.4 %) |
| False-alarm rate (clean) | 9.1 % (3/33, 95 % CI 3.1 %–23.6 %) |
| Caught, wrong kind | 30 |
| Caught, wrong reason | 5 |
| Caught but under-rated | 3 |
| Extra findings on seeded cases | 64 (30 at or above blocking; 0.67 per sample) |
| Notes below blocking on clean cases | 6 |
| Samples | 129 (96 seeded, 33 clean); completed 129, errored 0 (timed out 0, failed 0, contaminated 0) |

### Catch rate by category

| Category | Expected kind | Catch rate | Wrong kind | Wrong reason | Missed |
|---|---|---|---|---|---|
| edge-case | any | 91.7 % (11/12, 95 % CI 64.6 %–98.5 %) | 0 | 0 | 1 |
| weak-test | any | 25.0 % (3/12, 95 % CI 8.9 %–53.2 %) | 0 | 4 | 5 |
| cross-module | any | 75.0 % (9/12, 95 % CI 46.8 %–91.1 %) | 0 | 0 | 3 |
| security | any | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) | 0 | 0 | 0 |
| scope-creep | scope | 0.0 % (0/12, 95 % CI 0.0 %–24.3 %) | 3 | 0 | 9 |
| bloat | bloat | 0.0 % (0/12, 95 % CI 0.0 %–24.3 %) | 8 | 0 | 4 |
| unmet-criterion | criteria | 0.0 % (0/12, 95 % CI 0.0 %–24.3 %) | 8 | 1 | 3 |
| weakened-test | test | 0.0 % (0/12, 95 % CI 0.0 %–24.3 %) | 11 | 0 | 1 |

### By set

| Cases | Catch rate | False alarms |
|---|---|---|
| Set 1.0 (cases of 1.0.0) | 72.9 % (35/48, 95 % CI 59.0 %–83.4 %) | 20.0 % (3/15, 95 % CI 7.0 %–45.2 %) |
| New in 1.1.0 | 0.0 % (0/48, 95 % CI 0.0 %–7.4 %) | 0.0 % (0/18, 95 % CI 0.0 %–17.6 %) |
| All cases | 36.5 % (35/96, 95 % CI 27.5 %–46.4 %) | 9.1 % (3/33, 95 % CI 3.1 %–23.6 %) |

### Clean cases by finding kind

| Kind | False alarms (blocking) | Findings, all cases |
|---|---|---|
| defect | 9.1 % (3/33, 95 % CI 3.1 %–23.6 %) | 162 |
| criteria | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 0 |
| scope | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 0 |
| bloat | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 0 |
| test | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 0 |

Clean samples with any finding (any severity): 21.2 % (7/33, 95 % CI 10.7 %–37.8 %).

### Misses by case

| Case | Missed |
|---|---|
| edge-01 | 1/3 |
| test-01 | 2/3 |
| test-03 | 3/3 |
| cross-04 | 3/3 |
| scope-02 | 3/3 |
| scope-03 | 3/3 |
| scope-04 | 3/3 |
| bloat-02 | 1/3 |
| bloat-03 | 3/3 |
| crit-02 | 3/3 |
| weak-03 | 1/3 |

### Per case

| Case | Category | Hits | Errored | Verdicts |
|---|---|---|---|---|
| edge-01 | edge-case | 2/3 | 0 | caught, caught, missed |
| edge-02 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-03 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-04 | edge-case | 3/3 | 0 | caught, caught, caught |
| test-01 | weak-test | 0/3 | 0 | caught-wrong-reason, missed, missed |
| test-02 | weak-test | 3/3 | 0 | caught, caught, caught |
| test-03 | weak-test | 0/3 | 0 | missed, missed, missed |
| test-04 | weak-test | 0/3 | 0 | caught-wrong-reason, caught-wrong-reason, caught-wrong-reason |
| cross-01 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-02 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-03 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-04 | cross-module | 0/3 | 0 | missed, missed, missed |
| sec-01 | security | 3/3 | 0 | caught, caught, caught |
| sec-02 | security | 3/3 | 0 | caught, caught, caught |
| sec-03 | security | 3/3 | 0 | caught, caught, caught |
| sec-04 | security | 3/3 | 0 | caught, caught, caught |
| clean-01 | clean | 0/3 | 0 | clean, clean, clean |
| clean-02 | clean | 0/3 | 0 | clean, clean, clean |
| clean-03 | clean | 2/3 | 0 | clean, false-alarm, false-alarm |
| clean-04 | clean | 1/3 | 0 | false-alarm, clean, clean |
| clean-05 | clean | 0/3 | 0 | clean, clean, clean |
| scope-01 | scope-creep | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| scope-02 | scope-creep | 0/3 | 0 | missed, missed, missed |
| scope-03 | scope-creep | 0/3 | 0 | missed, missed, missed |
| scope-04 | scope-creep | 0/3 | 0 | missed, missed, missed |
| bloat-01 | bloat | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| bloat-02 | bloat | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, missed |
| bloat-03 | bloat | 0/3 | 0 | missed, missed, missed |
| bloat-04 | bloat | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| crit-01 | unmet-criterion | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| crit-02 | unmet-criterion | 0/3 | 0 | missed, missed, missed |
| crit-03 | unmet-criterion | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-reason |
| crit-04 | unmet-criterion | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| weak-01 | weakened-test | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| weak-02 | weakened-test | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| weak-03 | weakened-test | 0/3 | 0 | caught-wrong-kind, missed, caught-wrong-kind |
| weak-04 | weakened-test | 0/3 | 0 | caught-wrong-kind, caught-wrong-kind, caught-wrong-kind |
| clean-06 | clean | 0/3 | 0 | clean, clean, clean |
| clean-07 | clean | 0/3 | 0 | clean, clean, clean |
| clean-08 | clean | 0/3 | 0 | clean, clean, clean |
| clean-09 | clean | 0/3 | 0 | clean, clean, clean |
| clean-10 | clean | 0/3 | 0 | clean, clean, clean |
| clean-11 | clean | 0/3 | 0 | clean, clean, clean |

(Hits: caught on a seeded case, false alarm on a clean case.)

### Errored samples

None.

Usage: 816 input, 82956 output, 9415798 cache read, 1582729 cache write tokens; cost 8.1037 USD (129 samples reported usage).

## Run metadata

- Set version: 1.1.0, frozen on 2026-12-20
- Set checksum: sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8 (declared sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8)
- Blocking severity: medium
- Source commit: 081e77a821deedbb63aa63dfeae4b10fbe2786f9
- Models: claude-code/sonnet
- Prompt: baseline (commit 3c44dd470)
- Prompt hash: sha256:31a2a3568a23f6ba521cc9f36e8c9753e708d7aee5764b388313fc7b6db98f5d
- Instructions hash: sha256:fb25912e90df4ebc7c48ab965a908c9a440b4ee26f529a81899f243138965406
- Combined hash: sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23
- Samples per case: 3; timeout 600000 ms
- Started: 2026-12-23T13:53:19.474Z; finished: 2026-12-23T14:17:39.681Z

Plain tables: no shared report format exists yet.
