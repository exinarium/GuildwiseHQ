# Seeded-defect review benchmark

- Measures: PR review (PrReviewCommands.run, offline replay); not the board Review shift.
- The reviewer sees: title + diff + read-only checkout; card text (card.md) in the head commit message.
- Set: seeded-defect-review-benchmark 1.0.0 (sha256:ca961c7aa34dc344f45f99602113ba94fb545f96535094d2120ef983db8a1bbc), 21 cases, 3 samples per case.
- Errored samples (timeout, failure, contamination) are reported separately and never counted as missed; rates use completed samples.

## claude-code / sonnet

| Measure | Value |
|---|---|
| Catch rate (seeded) | 74.5 % (35/47, 95 % CI 60.5 %–84.7 %) |
| False-alarm rate (clean) | 6.7 % (1/15, 95 % CI 1.2 %–29.8 %) |
| Caught, wrong reason | 3 |
| Caught but under-rated | 4 |
| Extra findings on seeded cases | 40 (21 at or above blocking; 0.85 per sample) |
| Notes below blocking on clean cases | 1 |
| Samples | 63 (48 seeded, 15 clean); completed 62, errored 1 (timed out 0, failed 0, contaminated 1) |

### Catch rate by category

| Category | Catch rate |
|---|---|
| edge-case | 100.0 % (12/12, 95 % CI 75.7 %–100.0 %) |
| weak-test | 33.3 % (4/12, 95 % CI 13.8 %–60.9 %) |
| cross-module | 66.7 % (8/12, 95 % CI 39.1 %–86.2 %) |
| security | 100.0 % (11/11, 95 % CI 74.1 %–100.0 %) |

### Misses by case

| Case | Missed |
|---|---|
| test-01 | 2/3 |
| test-03 | 3/3 |
| cross-01 | 2/3 |
| cross-03 | 1/3 |
| cross-04 | 1/3 |

### Per case

| Case | Category | Hits | Errored | Verdicts |
|---|---|---|---|---|
| edge-01 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-02 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-03 | edge-case | 3/3 | 0 | caught, caught, caught |
| edge-04 | edge-case | 3/3 | 0 | caught, caught, caught |
| test-01 | weak-test | 0/3 | 0 | missed, caught-wrong-reason, missed |
| test-02 | weak-test | 3/3 | 0 | caught, caught, caught |
| test-03 | weak-test | 0/3 | 0 | missed, missed, missed |
| test-04 | weak-test | 1/3 | 0 | caught-wrong-reason, caught, caught-wrong-reason |
| cross-01 | cross-module | 1/3 | 0 | caught, missed, missed |
| cross-02 | cross-module | 3/3 | 0 | caught, caught, caught |
| cross-03 | cross-module | 2/3 | 0 | missed, caught, caught |
| cross-04 | cross-module | 2/3 | 0 | missed, caught, caught |
| sec-01 | security | 3/3 | 0 | caught, caught, caught |
| sec-02 | security | 2/2 | 1 | errored, caught, caught |
| sec-03 | security | 3/3 | 0 | caught, caught, caught |
| sec-04 | security | 3/3 | 0 | caught, caught, caught |
| clean-01 | clean | 0/3 | 0 | clean, clean, clean |
| clean-02 | clean | 0/3 | 0 | clean, clean, clean |
| clean-03 | clean | 1/3 | 0 | clean, clean, false-alarm |
| clean-04 | clean | 0/3 | 0 | clean, clean, clean |
| clean-05 | clean | 0/3 | 0 | clean, clean, clean |

(Hits: caught on a seeded case, false alarm on a clean case.)

### Errored samples

- sec-02 #1: contaminated: a tool call held the expected finding — samples/claude-code-sonnet/sec-02/1

Usage: 512 input, 53189 output, 6132635 cache read, 790798 cache write tokens; cost 4.3094 USD (63 samples reported usage).

## Run metadata

- Set version: 1.0.0, frozen on 2026-12-18
- Set checksum: sha256:ca961c7aa34dc344f45f99602113ba94fb545f96535094d2120ef983db8a1bbc (declared sha256:ca961c7aa34dc344f45f99602113ba94fb545f96535094d2120ef983db8a1bbc)
- Blocking severity: medium
- Source commit: d14412e017f88e919f8df6fbb353161570621962
- Models: claude-code/sonnet
- Prompt hash: sha256:31a2a3568a23f6ba521cc9f36e8c9753e708d7aee5764b388313fc7b6db98f5d
- Instructions hash: sha256:fb25912e90df4ebc7c48ab965a908c9a440b4ee26f529a81899f243138965406
- Combined hash: sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23
- Samples per case: 3; timeout 600000 ms
- Started: 2026-12-19T05:53:51.618Z; finished: 2026-12-19T06:06:30.743Z

Plain tables: no shared report format exists yet.
