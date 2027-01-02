# Review benchmark: comparison

- A: /home/guildwise-runner-prod/bench/gwp393-05558e9/benchmarks/review-defects/results/review-intent-20261220T125851Z/baseline/result.json
- B: /home/guildwise-runner-prod/bench/gwp510-081e77a82/benchmarks/review-defects/results/review-remeasure-20261223T134730Z/baseline/result.json
- Threshold: 15 pp

## claude-code / sonnet

| Measure | A | B | Δ |
|---|---|---|---|
| Catch rate | 33.7 % | 36.5 % | +2.8 pp (95 % CI -10.7 to +16.0 pp) |
| Catch rate: edge-case | 100.0 % | 91.7 % | -8.3 pp (95 % CI -35.4 to +16.9 pp) lower |
| Catch rate: weak-test | 25.0 % | 25.0 % | 0.0 pp (95 % CI -32.5 to +32.5 pp) |
| Catch rate: cross-module | 50.0 % | 75.0 % | +25.0 pp (95 % CI -12.4 to +54.4 pp) |
| Catch rate: security | 100.0 % | 100.0 % | 0.0 pp (95 % CI -24.3 to +25.9 pp) |
| Catch rate: scope-creep | 0.0 % | 0.0 % | 0.0 pp (95 % CI -24.3 to +24.3 pp) |
| Catch rate: bloat | 0.0 % | 0.0 % | 0.0 pp (95 % CI -24.3 to +24.3 pp) |
| Catch rate: unmet-criterion | 0.0 % | 0.0 % | 0.0 pp (95 % CI -24.3 to +24.3 pp) |
| Catch rate: weakened-test | 0.0 % | 0.0 % | 0.0 pp (95 % CI -24.3 to +24.3 pp) |
| False-alarm rate | 6.1 % | 9.1 % | +3.0 pp (95 % CI -11.8 to +18.2 pp) |
| Catch rate, cases of 1.0.0 | 68.1 % | 72.9 % | +4.8 pp (95 % CI -13.2 to +22.6 pp) |
| False alarms, cases of 1.0.0 | 13.3 % | 20.0 % | +6.7 pp (95 % CI -21.1 to +33.6 pp) |
| Catch rate, cases of 1.1.0-new | 0.0 % | 0.0 % | 0.0 pp (95 % CI -7.4 to +7.4 pp) |
| False alarms, cases of 1.1.0-new | 0.0 % | 0.0 % | 0.0 pp (95 % CI -17.6 to +17.6 pp) |
| Catch rate, cases of all | 33.7 % | 36.5 % | +2.8 pp (95 % CI -10.7 to +16.0 pp) |
| False alarms, cases of all | 6.1 % | 9.1 % | +3.0 pp (95 % CI -11.8 to +18.2 pp) |
| Caught, wrong reason | 4 | 5 | 1 |
| Extra findings | 58 | 64 | 6 |

### Per-case changes

- edge-01: 3/3 → 2/3
- cross-03: 0/3 → 3/3
- sec-02: 2/2 → 3/3
- clean-04: 0/3 → 1/3
