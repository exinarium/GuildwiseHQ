# Versions

Every frozen version of the set. A change to any case, the fixture, an oracle or the manifest is a new row, never an
edit of an existing one.

| Version | Date | Checksum | Note |
|---|---|---|---|
| 1.0.0 | 2026-12-18 | sha256:ca961c7aa34dc344f45f99602113ba94fb545f96535094d2120ef983db8a1bbc | First set: 16 seeded (4 per category), 5 clean |
| 1.0.1 | 2026-12-20 | sha256:7bbc2f05a67007cf8868c8461fe57410beec1e14d5b18a09a3e45f9f36884222 | Tighter match keywords for the 16 seeded cases (see Changes in 1.0.1); cases, fixture, locations and samples unchanged |
| 1.1.0 | 2026-12-20 | sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8 | Superset of 1.0.1 (its 21 cases and the fixture byte-identical): 4 each of scope-creep, bloat, unmet-criterion and weakened-test with an expected kind, 6 clean; PR bodies (`pr.md`) on the new cases |
| 1.1.1 | 2026-12-23 | sha256:4b782875cbcce1c7b8ef1a3df27e1031a7e9edae3a292bbe4302e3a14c54c446 | Match windows and sample lines of bloat-01, bloat-02 and bloat-03 in new-file line numbers (see Changes in 1.1.1); cases, fixture, oracles and keywords unchanged |

## Changes in 1.1.1

Why: these windows were given as line numbers of `change.patch`, not of the patched file. Do not compare 1.1.0 and
1.1.1 results for these three cases; re-score stored 1.1.0 findings with the 1.1.1 rules instead. The validator now
fails such a window (`window-not-file-lines`). Every other window of the set was checked against the patched files and
is unchanged.

- bloat-01 (`src/notify/receipt.ts`): `defect` 16-23 → 11-18; `match.locations[0]` 16-23 → 11-18;
  `match.locations[1]` 16-31 → 11-26; `samples.caught.line` and `samples.wrongReason.line` 16 → 11
- bloat-02 (`src/reports/sales.ts`): `match.locations[1]` 25-25 → 24-24
- bloat-03 (`src/orders/discounts.ts`): `defect` 31-34 → 34-37; `match.locations[0]` 31-34 → 34-37;
  `match.locations[1]` 30-34 → 33-37; `samples.caught.line` and `samples.wrongReason.line` 31 → 34

## Changes in 1.0.1

Why: broad keywords counted findings about other problems as catches (in the 1.0.0 run, nine such findings at
test-02, sec-01 and sec-04). Do not compare 1.0.0 and 1.0.1 catch rates directly for the changed cases; re-score
stored 1.0.0 findings with the 1.0.1 rules instead. (Re-scoring the GWP-319 run gives the same verdicts.)

- edge-01: removed cent, sum, round, divide; added left over, adds up, sum to, sums to, loses, 999
- edge-02: removed first, skip; added page-1
- edge-03: removed local, zone; added local midnight, local day, local time, local date
- edge-04: removed divi, zero, length; added zero orders, 0 orders, by zero, by 0, 0 / 0, 0/0, length is 0, length === 0
- test-01: removed 50, max, above, below; added 50%, 50 %, fifty, math.min
- test-02: removed check from the first group
- test-03: removed check from the first group, and * from the second
- test-04: removed time, now, 15 minutes; added 15 min, fifteen
- cross-01: removed error from the first group
- cross-02: removed cent, 100, unit, major; added cents, 100x, 100 times, x100, × 100, * 100, / 100, major unit, currency unit, main unit, main currency
- cross-03: removed duplicate, latest from the second group
- cross-04: removed order, line; added input order, original order, weight order, order of the weights, reorder, scrambl, weight, vat (discount kept)
- sec-01: first group is now requireshopaccess, member, tenant, idor (removed shop); removed check from the second group
- sec-02: removed .., escape, outside, path.join, path.posix.join; added ..\, outside the attachment, outside of the attachment, outside the base, outside the folder, outside the directory, arbitrary file
- sec-03: removed html, javascript; now two groups: note AND escape, escaping, unescaped, xss, inject, <script, onerror, sanitis, sanitiz
- sec-04: removed redact, header

Left as is: weak-test `test` group, cross-module `caller`, edge-04 `nan` (need word matching or a location change).
