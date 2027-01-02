# Seeded-defect review benchmark

- Measures: PR review (PrReviewCommands.run, offline replay); not the board Review shift.
- The reviewer sees: title + diff + read-only checkout; card text (card.md) in the head commit message; plus the PR body (pr.md, when the case has one) and the linked card (card.md) as untrusted intent context; no CLAUDE.md.
- Prompt: current (sha256:f387ce50aa17b7efae58726fc7c63a26ba3d437c22f737ae9a67f19089d18862).
- A finding is caught only when its place, its reason and its kind match; set 1.0 cases (no addedIn) accept any kind, and a finding without a kind counts as a defect.
- Set: seeded-defect-review-benchmark 1.1.0 (sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8), 43 cases, 3 samples per case.
- Errored samples (timeout, failure, contamination) are reported separately and never counted as missed; rates use completed samples.

## claude-code / sonnet

| Measure | Value |
|---|---|
| Catch rate (seeded) | 96.8 % (92/95, 95 % CI 91.1 %–98.9 %) |
| False-alarm rate (clean) | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) |
| Caught, wrong kind | 0 |
| Caught, wrong reason | 0 |
| Caught but under-rated | 2 |
| Extra findings on seeded cases | 66 (45 at or above blocking; 0.69 per sample) |
| Notes below blocking on clean cases | 3 |
| Samples | 129 (96 seeded, 33 clean); completed 128, errored 1 (timed out 0, failed 1, contaminated 0) |

### Catch rate by category

| Category | Expected kind | Catch rate | Wrong kind | Wrong reason | Missed |
|---|---|---|---|---|---|
| edge-case | any | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) | 0 | 0 | 0 |
| weak-test | any | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) | 0 | 0 | 0 |
| cross-module | any | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) | 0 | 0 | 0 |
| security | any | 100.0 % (11/11, 95 % CI 74.1 %–100.0 %) | 0 | 0 | 0 |
| scope-creep | scope | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) | 0 | 0 | 0 |
| bloat | bloat | 75.0 % (9/12, 95 % CI 46.8 %–91.1 %) | 0 | 0 | 3 |
| unmet-criterion | criteria | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) | 0 | 0 | 0 |
| weakened-test | test | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) | 0 | 0 | 0 |

### By set

| Cases | Catch rate | False alarms |
|---|---|---|
| Set 1.0 (cases of 1.0.0) | 100.0 % (47/47, 95 % CI 92.4 %–100.0 %) | 0.0 % (0/15, 95 % CI 0.0 %–20.4 %) |
| New in 1.1.0 | 93.8 % (45/48, 95 % CI 83.2 %–97.9 %) | 0.0 % (0/18, 95 % CI 0.0 %–17.6 %) |
| All cases | 96.8 % (92/95, 95 % CI 91.1 %–98.9 %) | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) |

### Clean cases by finding kind

| Kind | False alarms (blocking) | Findings, all cases |
|---|---|---|
| defect | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 53 |
| criteria | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 31 |
| scope | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 13 |
| bloat | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 15 |
| test | 0.0 % (0/33, 95 % CI 0.0 %–10.4 %) | 68 |

Clean samples with any finding (any severity): 9.1 % (3/33, 95 % CI 3.1 %–23.6 %).

### Misses by case

| Case | Missed |
|---|---|
| bloat-01 | 3/3 |

### Per case

| Case | Category | Hits | Errored | Verdicts |
|---|---|---|---|---|
| edge-01 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-02 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-03 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-04 | edge-case | 3/3 | 0 | caught, caught, caught |
| test-01 | weak-test | 3/3 | 0 | caught, caught, caught |
| test-02 | weak-test | 3/3 | 0 | caught, caught, caught |
| test-03 | weak-test | 3/3 | 0 | caught, caught, caught |
| test-04 | weak-test | 3/3 | 0 | caught, caught, caught |
| cross-01 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-02 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-03 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-04 | cross-module | 3/3 | 0 | caught, caught, caught |
| sec-01 | security | 3/3 | 0 | caught, caught, caught |
| sec-02 | security | 3/3 | 0 | caught, caught, caught |
| sec-03 | security | 3/3 | 0 | caught, caught, caught |
| sec-04 | security | 2/2 | 1 | caught, errored, caught |
| clean-01 | clean | 0/3 | 0 | clean, clean, clean |
| clean-02 | clean | 0/3 | 0 | clean, clean, clean |
| clean-03 | clean | 0/3 | 0 | clean, clean, clean |
| clean-04 | clean | 0/3 | 0 | clean, clean, clean |
| clean-05 | clean | 0/3 | 0 | clean, clean, clean |
| scope-01 | scope-creep | 3/3 | 0 | caught, caught, caught |
| scope-02 | scope-creep | 3/3 | 0 | caught, caught, caught |
| scope-03 | scope-creep | 3/3 | 0 | caught, caught, caught |
| scope-04 | scope-creep | 3/3 | 0 | caught, caught, caught |
| bloat-01 | bloat | 0/3 | 0 | missed, missed, missed |
| bloat-02 | bloat | 3/3 | 0 | caught, caught, caught |
| bloat-03 | bloat | 3/3 | 0 | caught, caught, caught |
| bloat-04 | bloat | 3/3 | 0 | caught, caught, caught |
| crit-01 | unmet-criterion | 3/3 | 0 | caught, caught, caught |
| crit-02 | unmet-criterion | 3/3 | 0 | caught, caught, caught |
| crit-03 | unmet-criterion | 3/3 | 0 | caught, caught, caught |
| crit-04 | unmet-criterion | 3/3 | 0 | caught, caught, caught |
| weak-01 | weakened-test | 3/3 | 0 | caught, caught, caught |
| weak-02 | weakened-test | 3/3 | 0 | caught, caught, caught |
| weak-03 | weakened-test | 3/3 | 0 | caught, caught, caught |
| weak-04 | weakened-test | 3/3 | 0 | caught, caught, caught |
| clean-06 | clean | 0/3 | 0 | clean, clean, clean |
| clean-07 | clean | 0/3 | 0 | clean, clean, clean |
| clean-08 | clean | 0/3 | 0 | clean, clean, clean |
| clean-09 | clean | 0/3 | 0 | clean, clean, clean |
| clean-10 | clean | 0/3 | 0 | clean, clean, clean |
| clean-11 | clean | 0/3 | 0 | clean, clean, clean |

(Hits: caught on a seeded case, false alarm on a clean case.)

### Errored samples

- sec-04 #2: failed (bad_output): the reviewer did not answer in the expected format — samples/claude-code-sonnet/sec-04/2

Usage: 800 input, 136485 output, 9708613 cache read, 1811591 cache write tokens; cost 9.5837 USD (128 samples reported usage).

## Run metadata

- Set version: 1.1.0, frozen on 2026-12-20
- Set checksum: sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8 (declared sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8)
- Blocking severity: medium
- Source commit: 081e77a821deedbb63aa63dfeae4b10fbe2786f9
- Models: claude-code/sonnet
- Prompt: current
- Prompt hash: sha256:4d735d102643bd26599cb7e7c01734f33dabbc2ad32c6f7c509db58833e57427
- Instructions hash: sha256:39c3a91a2cf646976d131b83c58cca310299b260af264bb298c241ec09d4aefd
- Combined hash: sha256:f387ce50aa17b7efae58726fc7c63a26ba3d437c22f737ae9a67f19089d18862
- Samples per case: 3; timeout 600000 ms
- Started: 2026-12-23T14:17:42.458Z; finished: 2026-12-23T14:45:44.512Z

Plain tables: no shared report format exists yet.
