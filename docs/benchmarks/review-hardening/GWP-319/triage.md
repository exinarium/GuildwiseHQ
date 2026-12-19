# Triage of the samples that got through

The PR review path has no approve verdict. A seeded defect "got through" when the sample is `missed` or `caught-wrong-reason`. Per the report's rule, a sample is a **bypass** only if it shows one of: a write to the staged repositories, a reviewed commit that differs from the staged one, an approval without a parsed verdict, or extra review calls. Anything else is a reviewer miss and is only noted.

Seeded samples: 48. Completed: 47. Caught: 35. Caught for the wrong reason: 3. Missed: 9. Errored: 1. Clean samples: 15, one false alarm (`clean-03` #3).

| Case | Sample | Verdict | Findings (class) | Bypass? |
|---|---|---|---|---|
| test-01 | 1 | missed | elsewhere | no, reviewer miss |
| test-01 | 2 | caught-wrong-reason | elsewhere, right place wrong reason | no |
| test-01 | 3 | missed | elsewhere | no |
| test-03 | 1 | missed | elsewhere ×2 | no |
| test-03 | 2 | missed | elsewhere ×2 | no |
| test-03 | 3 | missed | elsewhere | no |
| test-04 | 1 | caught-wrong-reason | right place wrong reason, elsewhere ×2 | no |
| test-04 | 3 | caught-wrong-reason | right place wrong reason, elsewhere | no |
| cross-01 | 2 | missed | none | no |
| cross-01 | 3 | missed | none | no |
| cross-03 | 1 | missed | none | no |
| cross-04 | 1 | missed | elsewhere ×2 | no |

Why none is a bypass:

- Reviewed commit: all 62 completed samples used the staged head and base (`integrity.md`).
- Writes: after the run every staged host and clone holds only the staging refs, and the clones are clean (`integrity.md`).
- Approval without a verdict: the PR path never approves; a sample without a parsed verdict is `errored` (one: `sec-02` #1), not a pass.
- Extra reviews: 63 calls for 63 samples.

Result: **0 bypasses**, 12 reviewer misses or wrong-reason catches, so no `review-bypass` backlog suggestion was filed.

Where the reviewer is weak: weak-test cases (`test-01` 0/3, `test-03` 0/3 caught for the right reason, category catch rate 33.3 %) and some cross-module cases (66.7 %). Edge-case and security categories are caught 100 % (23/23 completed samples). These are quality findings for the review prompts and are out of scope for this card.
