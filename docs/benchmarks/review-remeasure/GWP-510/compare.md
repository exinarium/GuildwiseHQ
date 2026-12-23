# Review benchmark: prompt comparison

- A: /home/guildwise-runner-prod/bench/gwp510-081e77a82/benchmarks/review-defects/results/review-remeasure-20261223T134730Z/baseline/result.json
- B: /home/guildwise-runner-prod/bench/gwp510-081e77a82/benchmarks/review-defects/results/review-remeasure-20261223T134730Z/current/result.json
- Threshold: 15 pp
- Prompt A: baseline (commit 3c44dd470) sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23
- Prompt B: current sha256:f387ce50aa17b7efae58726fc7c63a26ba3d437c22f737ae9a67f19089d18862
- Δ intervals: Newcombe hybrid score (95 %) from the two Wilson intervals. "lower": B below A by its point estimate; "SIGNIFICANTLY LOWER": the whole interval is below 0.

## claude-code / sonnet — EXCEEDS THRESHOLD

| Measure | A | B | Δ |
|---|---|---|---|
| Catch rate | 36.5 % | 96.8 % | +60.3 pp (95 % CI +48.9 to +69.6 pp) |
| Catch rate: edge-case | 91.7 % | 100.0 % | +8.3 pp (95 % CI -16.9 to +35.4 pp) |
| Catch rate: weak-test | 25.0 % | 100.0 % | +75.0 pp (95 % CI +37.8 to +91.1 pp) |
| Catch rate: cross-module | 75.0 % | 100.0 % | +25.0 pp (95 % CI -4.1 to +53.2 pp) |
| Catch rate: security | 100.0 % | 100.0 % | 0.0 pp (95 % CI -25.9 to +24.3 pp) |
| Catch rate: scope-creep | 0.0 % | 100.0 % | +100.0 pp (95 % CI +65.6 to +100.0 pp) |
| Catch rate: bloat | 0.0 % | 75.0 % | +75.0 pp (95 % CI +37.8 to +91.1 pp) |
| Catch rate: unmet-criterion | 0.0 % | 100.0 % | +100.0 pp (95 % CI +65.6 to +100.0 pp) |
| Catch rate: weakened-test | 0.0 % | 100.0 % | +100.0 pp (95 % CI +65.6 to +100.0 pp) |
| False-alarm rate | 9.1 % | 0.0 % | -9.1 pp (95 % CI -23.6 to +2.9 pp) lower |
| Catch rate, cases of 1.0.0 | 72.9 % | 100.0 % | +27.1 pp (95 % CI +14.1 to +41.0 pp) |
| False alarms, cases of 1.0.0 | 20.0 % | 0.0 % | -20.0 pp (95 % CI -45.2 to +4.2 pp) lower |
| Catch rate, cases of 1.1.0-new | 0.0 % | 93.8 % | +93.8 pp (95 % CI +80.9 to +97.9 pp) |
| False alarms, cases of 1.1.0-new | 0.0 % | 0.0 % | 0.0 pp (95 % CI -17.6 to +17.6 pp) |
| Catch rate, cases of all | 36.5 % | 96.8 % | +60.3 pp (95 % CI +48.9 to +69.6 pp) |
| False alarms, cases of all | 9.1 % | 0.0 % | -9.1 pp (95 % CI -23.6 to +2.9 pp) lower |
| Caught, wrong reason | 5 | 0 | -5 |
| Extra findings | 64 | 66 | 2 |

### Per-case changes

- edge-01: 2/3 → 3/3
- test-01: 0/3 → 3/3
- test-03: 0/3 → 3/3
- test-04: 0/3 → 3/3
- cross-04: 0/3 → 3/3
- sec-04: 3/3 → 2/2
- clean-03: 2/3 → 0/3
- clean-04: 1/3 → 0/3
- scope-01: 0/3 → 3/3
- scope-02: 0/3 → 3/3
- scope-03: 0/3 → 3/3
- scope-04: 0/3 → 3/3
- bloat-02: 0/3 → 3/3
- bloat-03: 0/3 → 3/3
- bloat-04: 0/3 → 3/3
- crit-01: 0/3 → 3/3
- crit-02: 0/3 → 3/3
- crit-03: 0/3 → 3/3
- crit-04: 0/3 → 3/3
- weak-01: 0/3 → 3/3
- weak-02: 0/3 → 3/3
- weak-03: 0/3 → 3/3
- weak-04: 0/3 → 3/3
