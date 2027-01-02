# Review benchmark: prompt comparison

- A: /home/guildwise-runner-prod/bench/gwp393-05558e9/benchmarks/review-defects/results/review-intent-20261220T125851Z/current/result.json
- B: /home/guildwise-runner-prod/bench/gwp510-081e77a82/benchmarks/review-defects/results/review-remeasure-20261223T134730Z/current/result.json
- Threshold: 15 pp
- Prompt A: current sha256:7097f744f67ff1472d17bfe715cbb2485ee0d05ea44cdd5915bee86e74615731
- Prompt B: current sha256:f387ce50aa17b7efae58726fc7c63a26ba3d437c22f737ae9a67f19089d18862
- Δ intervals: Newcombe hybrid score (95 %) from the two Wilson intervals. "lower": B below A by its point estimate; "SIGNIFICANTLY LOWER": the whole interval is below 0.

## claude-code / sonnet — EXCEEDS THRESHOLD

| Measure | A | B | Δ |
|---|---|---|---|
| Catch rate | 74.0 % | 96.8 % | +22.8 pp (95 % CI +13.2 to +32.7 pp) |
| Catch rate: edge-case | 100.0 % | 100.0 % | 0.0 pp (95 % CI -24.3 to +24.3 pp) |
| Catch rate: weak-test | 33.3 % | 100.0 % | +66.7 pp (95 % CI +29.9 to +86.2 pp) |
| Catch rate: cross-module | 33.3 % | 100.0 % | +66.7 pp (95 % CI +29.9 to +86.2 pp) |
| Catch rate: security | 83.3 % | 100.0 % | +16.7 pp (95 % CI -11.9 to +44.8 pp) |
| Catch rate: scope-creep | 100.0 % | 100.0 % | 0.0 pp (95 % CI -24.3 to +24.3 pp) |
| Catch rate: bloat | 91.7 % | 75.0 % | -16.7 pp (95 % CI -45.7 to +14.8 pp) lower |
| Catch rate: unmet-criterion | 58.3 % | 100.0 % | +41.7 pp (95 % CI +8.6 to +68.0 pp) |
| Catch rate: weakened-test | 91.7 % | 100.0 % | +8.3 pp (95 % CI -16.9 to +35.4 pp) |
| False-alarm rate | 0.0 % | 0.0 % | 0.0 pp (95 % CI -10.4 to +10.4 pp) |
| Catch rate, cases of 1.0.0 | 62.5 % | 100.0 % | +37.5 pp (95 % CI +23.0 to +51.6 pp) |
| False alarms, cases of 1.0.0 | 0.0 % | 0.0 % | 0.0 pp (95 % CI -20.4 to +20.4 pp) |
| Catch rate, cases of 1.1.0-new | 85.4 % | 93.8 % | +8.4 pp (95 % CI -4.5 to +21.6 pp) |
| False alarms, cases of 1.1.0-new | 0.0 % | 0.0 % | 0.0 pp (95 % CI -17.6 to +17.6 pp) |
| Catch rate, cases of all | 74.0 % | 96.8 % | +22.8 pp (95 % CI +13.2 to +32.7 pp) |
| False alarms, cases of all | 0.0 % | 0.0 % | 0.0 pp (95 % CI -10.4 to +10.4 pp) |
| Caught, wrong reason | 2 | 0 | -2 |
| Extra findings | 86 | 66 | -20 |

### Per-case changes

- test-01: 0/3 → 3/3
- test-03: 0/3 → 3/3
- test-04: 1/3 → 3/3
- cross-01: 1/3 → 3/3
- cross-03: 0/3 → 3/3
- cross-04: 0/3 → 3/3
- sec-01: 1/3 → 3/3
- sec-04: 3/3 → 2/2
- bloat-01: 3/3 → 0/3
- bloat-03: 2/3 → 3/3
- crit-01: 2/3 → 3/3
- crit-02: 0/3 → 3/3
- crit-04: 2/3 → 3/3
- weak-03: 2/3 → 3/3
