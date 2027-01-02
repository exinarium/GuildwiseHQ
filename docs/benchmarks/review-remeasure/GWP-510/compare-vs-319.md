# Review benchmark: prompt comparison

> WARNING: NOT COMPARABLE (set version differs (1.0.0 vs 1.1.0); set checksum differs (sha256:ca961c7aa34dc344f45f99602113ba94fb545f96535094d2120ef983db8a1bbc vs sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8))

- A: /home/guildwise-runner-prod/bench/gwp510-081e77a82/docs/benchmarks/review-hardening/GWP-319/result.json
- B: /home/guildwise-runner-prod/bench/gwp510-081e77a82/benchmarks/review-defects/results/review-remeasure-20261223T134730Z/current/result.json
- Threshold: 15 pp
- Prompt A: current sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23
- Prompt B: current sha256:f387ce50aa17b7efae58726fc7c63a26ba3d437c22f737ae9a67f19089d18862
- Δ intervals: Newcombe hybrid score (95 %) from the two Wilson intervals. "lower": B below A by its point estimate; "SIGNIFICANTLY LOWER": the whole interval is below 0.

## claude-code / sonnet — EXCEEDS THRESHOLD

| Measure | A | B | Δ |
|---|---|---|---|
| Catch rate | 74.5 % | 96.8 % | +22.3 pp (95 % CI +10.6 to +36.5 pp) |
| Catch rate: edge-case | 100.0 % | 100.0 % | 0.0 pp (95 % CI -24.3 to +24.3 pp) |
| Catch rate: weak-test | 33.3 % | 100.0 % | +66.7 pp (95 % CI +29.9 to +86.2 pp) |
| Catch rate: cross-module | 66.7 % | 100.0 % | +33.3 pp (95 % CI +2.2 to +60.9 pp) |
| Catch rate: security | 100.0 % | 100.0 % | 0.0 pp (95 % CI -25.9 to +25.9 pp) |
| Catch rate: scope-creep | n/a | 100.0 % | n/a |
| Catch rate: bloat | n/a | 75.0 % | n/a |
| Catch rate: unmet-criterion | n/a | 100.0 % | n/a |
| Catch rate: weakened-test | n/a | 100.0 % | n/a |
| False-alarm rate | 6.7 % | 0.0 % | -6.7 pp (95 % CI -29.8 to +5.1 pp) lower |
| Caught, wrong reason | 3 | 0 | -3 |
| Extra findings | 40 | 66 | 26 |

### Per-case changes

- test-01: 0/3 → 3/3
- test-03: 0/3 → 3/3
- test-04: 1/3 → 3/3
- cross-01: 1/3 → 3/3
- cross-03: 2/3 → 3/3
- cross-04: 2/3 → 3/3
- sec-02: 2/2 → 3/3
- sec-04: 3/3 → 2/2
- clean-03: 1/3 → 0/3
