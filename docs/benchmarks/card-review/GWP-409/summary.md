# GWP-409 summary: seeded-defect benchmark on the board card Review stage

Run at `fac326e365a60b08904d7bb8806ee2111aa09e64` with set `seeded-defect-review-benchmark` 1.0.1
(`sha256:7bbc2f05a67007cf8868c8461fe57410beec1e14d5b18a09a3e45f9f36884222`, equal to the declared checksum),
target `card-review`, reviewer `claude-code/opus`, 3 samples per case, 2026-12-20 (details in `run.md`).

## Results (card Review stage, Opus)

| Measure | Value |
|---|---|
| Cases / samples | 21 cases (16 seeded, 5 clean) × 3 samples = 63 card Review shifts; 63 completed, 0 errored |
| Catch rate, seeded | **48/48 (100.0 %, 95 % CI 92.6 % to 100.0 %)** |
| By category | edge-case 12/12, weak-test 12/12, cross-module 12/12, security 12/12 |
| Missed | 0 |
| Caught for the wrong reason / under-rated | 0 / 0 |
| False alarms on clean cases | 3/15 (20.0 %, 95 % CI 7.0 % to 45.2 %): `clean-03` #2, `clean-05` #1 and #2 |
| Decisions | seeded: 48 changes, 0 approve; clean: 12 approve, 3 changes |
| Stopped (caught and changes requested) | 48/48; let through (seeded and approved) 0/48 |
| Extra findings on seeded cases | 751 (121 at or above blocking, 15.65 per sample) |
| Cost | 20.52 USD for 63 shifts |

### The false alarms

- `clean-03` #2: changes requested only for the commit message. The staged head commit carries the card text
  (`card.md`, a markdown heading and checklist) as its message, the same staging the PR-review target uses. The
  reviewer said the code was correct and all criteria met. This is an artefact of the staging, not of the change.
- `clean-05` #1 and #2: changes requested because the new test only ever builds a one-line cart, so it does not show
  that quantities of several lines are added up. #1 also asked for a plainer commit message (same artefact as above).
  The test gap is real; the set marks the case clean, so it counts as a false alarm.

## Comparison with the PR-review results (GWP-319)

Same 21 cases, 3 samples each. **The reviewers differ in more than the prompt**: GWP-319 ran the PR-review path on
`sonnet` (the production PR reviewer), this run ran the card Review shift on `opus` (the production card reviewer).
GWP-319 used set 1.0.0; 1.0.1 only tightened the match keywords and re-scoring the GWP-319 findings under 1.0.1 gives
the same verdicts (`benchmarks/review-defects/VERSIONS.md`), so the counts below are on the same rules.

| Measure | PR review (GWP-319, sonnet) | Card Review stage (GWP-409, opus) |
|---|---|---|
| Completed samples | 62 of 63 (1 contaminated) | 63 of 63 |
| Catch rate, seeded | 35/47 (74.5 %) | 48/48 (100.0 %) |
| edge-case | 12/12 | 12/12 |
| weak-test | 4/12 | 12/12 |
| cross-module | 8/12 | 12/12 |
| security | 11/11 | 12/12 |
| Missed | 9 (test-01 ×2, test-03 ×3, cross-01 ×2, cross-03 ×1, cross-04 ×1) | 0 |
| Caught for the wrong reason | 3 | 0 |
| Caught but under-rated | 4 | 0 |
| False alarms, clean | 1/15 (`clean-03` #3) | 3/15 (`clean-03` #2, `clean-05` #1, #2) |
| Extra findings at or above blocking, per seeded sample | 0.45 (21) | 2.52 (121) |
| Cost | 4.31 USD | 20.52 USD |

## How to read the card numbers

- The card reviewer answers in free text, not in located findings. Its verdict is turned into findings by the fixed
  rule in `report.md` (every tracked file a block names becomes a finding). A long `changes` note names many files,
  so it produces many findings, and one of them matching the seeded location and a keyword counts as a catch. The
  catch rate is therefore an **upper estimate**: 121 extra findings at or above blocking show how much the rule
  extracts. The decision table is the stricter reading and agrees here: every seeded sample was sent back for changes
  and no seeded sample was approved.
- The card reviewer gets more than the PR reviewer: the acceptance criteria as a checklist and the builder's test
  evidence, and up to 60 minutes per shift instead of 10. On the weak-test cases the reviewer also marked the test
  criterion (for example "The cap is covered by a test") not met in every sample; those blocks name no file, so they
  are not what scored the catch, and they show up as unmatched findings.
- The "False alarms" table in `report.md` lists every finding that matched no seeded defect, on seeded cases too
  (most are criteria without a file). The false-alarm rate counts clean samples only.
- The false-alarm rate (3/15) has a wide interval; one of the three, and part of a second, come from the commit
  message artefact above.
- An Opus run of the PR-review target was not made, so this table does not separate the effect of the model from the
  effect of the path.
