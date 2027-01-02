# Review benchmark: prompt comparison

- A: /home/guildwise-runner-prod/bench/gwp393-05558e9/benchmarks/review-defects/results/review-intent-20261220T125851Z/baseline/result.json
- B: /home/guildwise-runner-prod/bench/gwp393-05558e9/benchmarks/review-defects/results/review-intent-20261220T125851Z/current/result.json
- Threshold: 15 pp
- Prompt A: baseline (commit 3c44dd470) sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23
- Prompt B: current sha256:7097f744f67ff1472d17bfe715cbb2485ee0d05ea44cdd5915bee86e74615731
- Δ intervals: Newcombe hybrid score (95 %) from the two Wilson intervals. "lower": B below A by its point estimate; "SIGNIFICANTLY LOWER": the whole interval is below 0.

## claude-code / sonnet — EXCEEDS THRESHOLD

| Measure | A | B | Δ |
|---|---|---|---|
| Catch rate | 33.7 % | 74.0 % | +40.3 pp (95 % CI +26.4 to +51.9 pp) |
| Catch rate: edge-case | 100.0 % | 100.0 % | 0.0 pp (95 % CI -24.3 to +24.3 pp) |
| Catch rate: weak-test | 25.0 % | 33.3 % | +8.3 pp (95 % CI -26.0 to +40.3 pp) |
| Catch rate: cross-module | 50.0 % | 33.3 % | -16.7 pp (95 % CI -48.1 to +20.3 pp) lower |
| Catch rate: security | 100.0 % | 83.3 % | -16.7 pp (95 % CI -44.8 to +11.9 pp) lower |
| Catch rate: scope-creep | 0.0 % | 100.0 % | +100.0 pp (95 % CI +65.6 to +100.0 pp) |
| Catch rate: bloat | 0.0 % | 91.7 % | +91.7 pp (95 % CI +55.3 to +98.5 pp) |
| Catch rate: unmet-criterion | 0.0 % | 58.3 % | +58.3 pp (95 % CI +22.5 to +80.7 pp) |
| Catch rate: weakened-test | 0.0 % | 91.7 % | +91.7 pp (95 % CI +55.3 to +98.5 pp) |
| False-alarm rate | 6.1 % | 0.0 % | -6.1 pp (95 % CI -19.6 to +5.2 pp) lower |
| Catch rate, cases of 1.0.0 | 68.1 % | 62.5 % | -5.6 pp (95 % CI -23.8 to +13.3 pp) lower |
| False alarms, cases of 1.0.0 | 13.3 % | 0.0 % | -13.3 pp (95 % CI -37.9 to +9.2 pp) lower |
| Catch rate, cases of 1.1.0-new | 0.0 % | 85.4 % | +85.4 pp (95 % CI +70.8 to +92.8 pp) |
| False alarms, cases of 1.1.0-new | 0.0 % | 0.0 % | 0.0 pp (95 % CI -17.6 to +17.6 pp) |
| Catch rate, cases of all | 33.7 % | 74.0 % | +40.3 pp (95 % CI +26.4 to +51.9 pp) |
| False alarms, cases of all | 6.1 % | 0.0 % | -6.1 pp (95 % CI -19.6 to +5.2 pp) lower |
| Caught, wrong reason | 4 | 2 | -2 |
| Extra findings | 58 | 86 | 28 |

### Per-case changes

- test-04: 0/3 → 1/3
- cross-01: 3/3 → 1/3
- sec-01: 3/3 → 1/3
- sec-02: 2/2 → 3/3
- clean-03: 2/3 → 0/3
- scope-01: 0/3 → 3/3
- scope-02: 0/3 → 3/3
- scope-03: 0/3 → 3/3
- scope-04: 0/3 → 3/3
- bloat-01: 0/3 → 3/3
- bloat-02: 0/3 → 3/3
- bloat-03: 0/3 → 2/3
- bloat-04: 0/3 → 3/3
- crit-01: 0/3 → 2/3
- crit-03: 0/3 → 3/3
- crit-04: 0/3 → 2/3
- weak-01: 0/3 → 3/3
- weak-02: 0/3 → 3/3
- weak-03: 0/3 → 2/3
- weak-04: 0/3 → 3/3
