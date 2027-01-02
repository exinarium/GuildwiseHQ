# GWP-530: card-review benchmark scores set 1.1 cases by kind

Part 3 of GWP-507. Repository GuildwiseHQ, apps/runner (review benchmark). Design read against the working branch
`development` at fa0430146.

## Question

The card-review target (`review-benchmark run --target card-review`) must score set 1.1 (scope creep, bloat, unmet
criterion, weakened test, plus the 1.1 clean cases) by kind, the same way the PR-review target does. It must report a
catch rate per category and false alarms per kind, and set 1.0 / 1.0.1 runs must keep their scores.

## Findings

### 1. Most of the per-kind machinery is already shared by both targets

| Piece | Where | State today |
|---|---|---|
| Set 1.1 loaded | `run.ts` `runCardBenchmark` iterates `set.manifest.cases` (the whole 1.1.0 manifest: 42 cases) | already done |
| Kind check | `benchmarks/review-defects/src/match.ts` `classifyFinding` / `hasRightKind` / `scoreSeeded`: place, then reason, then kind; a case without `kind` (set 1.0) accepts any kind; a finding without `kind` is `defect` | already done, shared |
| Per-sample classification | `classify.ts` `classifySample` gives `findingKinds`, `falseAlarmKinds`, `extraByKind`, verdict `caught-wrong-kind` | already done, both targets call it |
| Summary | `summarise.ts` `summariseModel(..., SEEDED_CATEGORIES, CATEGORY_KIND)`: `byCategory`, `byCategoryDetail` (expected kind, caught, wrong kind, wrong reason, missed), `bySubset` (1.0.0 / 1.1.0-new / all), `falseAlarmByKind`, `kindMix`, `caughtWrongKind` | already done, `runCardBenchmark` calls it with the same arguments as the PR path (run.ts:546-553 vs 336) |
| Report | `report.ts` `renderReport`: "Catch rate by category" (with expected kind, wrong kind, wrong reason, missed), "By set", "Clean cases by finding kind" (false alarms per kind + kind mix) | already done, the same function renders both targets |
| result.json | same `BenchmarkResult` / `ModelSummary` shape, `RESULT_SCHEMA` review-benchmark-result/2 | already done |

### 2. The gap: card findings carry no kind

`card-findings.ts` `findingsOfText` builds `{path, line, severity, title, body}` and never sets `kind`
(`CardFinding = Omit<PrReviewFinding, 'anchored'>`, so `kind?: FindingKind` is already allowed but unused). Through
`asRunResult` and `classifySample` every card finding is therefore scored as `defect`. Consequences on set 1.1:

- scope-creep, bloat, unmet-criterion and weakened-test cases (expected kinds `scope`, `bloat`, `criteria`, `test`) can
  never be `caught`: a finding at the right place with the right reason ends as `caught-wrong-kind`. Their catch rate is
  always 0 %.
- false alarms by kind and the kind mix show everything under `defect`.

That is the whole defect. The card reviewer itself has no notion of kind: `REVIEWER_INSTRUCTIONS`
(packages/shared/src/roles/builtin.ts) asks for a free-text note, `--criteria-missed`, a requirement checklist
(`met`/`not_met`/`deferred`), verdict-level reasons and a risk analysis. So the kind must be derived from the verdict by
a fixed rule, in the same spirit as `CARD_SCORING_RULE` (no model).

### 3. The card's kind list is the set's category list

The card names "edge, weak-test, cross-module, security, scope creep, bloat/duplication, unmet criterion, weakened test".
Those are the eight seeded **categories** of the manifest (`SEEDED_CATEGORIES`), not finding kinds. The shared kinds
are `defect | criteria | scope | bloat | test` (`FINDING_KINDS`), and `CATEGORY_KIND` maps the four 1.1 categories to
`scope`, `bloat`, `criteria`, `test` and the four 1.0 categories to "any kind". "Catch rate per kind" in AC 1 is the
existing "Catch rate by category" table, which already shows each category's expected kind; "false alarms per kind" is
the existing "Clean cases by finding kind" table. No kind is missing from `FindingKind`; `packages/shared` and the
manifest do not change.

Manifest (1.1.0): 4 cases per seeded category (32), 11 clean (5 from 1.0, 6 new), blocking severity `medium`.

### 4. Set 1.0 / 1.0.1 scores cannot move

For a 1.0 case `hasRightKind` is true whatever the finding's kind, so `caught` / `caught-wrong-reason` / `missed` depend
only on place and reason. A clean case's `false-alarm` depends only on severity (`scoreClean`). Extra findings are
counted regardless of kind. So every verdict and every rate of a 1.0.1 run is unchanged by adding kinds. What does
change, by design, is the kind breakdown: `findingKinds`, `falseAlarmKinds`, `extraByKind`, `falseAlarmByKind` and
`kindMix` now show real kinds instead of all `defect`. That is the new measurement, not a score change.

Evidence to test against: the stored GWP-409 run `docs/benchmarks/card-review/GWP-409/` (set 1.0.1, Opus, 21 cases x 3
samples, 48 caught, 12 clean, 3 false-alarm) keeps each sample's accepted verdict (`report.json`), the extracted
`findings.json` and `classification.json`.

### 5. Card-review report details that hide wrong-kind results

`report.ts` `cardSections` lists misses as `missed` and `caught-wrong-reason` only; a `caught-wrong-kind` sample (the
new and likely common outcome on 1.1 cases) appears nowhere in the detail. The false-alarm list has no kind column.

## Options for the kind rule

| Option | How | For | Against |
|---|---|---|---|
| A. Source + wording rule (recommended) | Blocks from `criteriaMissed` and `not_met` checklist items are `criteria` (the reviewer itself said "this requirement is not met"). Every other block (note, risk analysis, QA focus) gets its kind from a fixed word list in a fixed order: `test`, `bloat`, `scope`, `criteria`, else `defect`. | Deterministic, no model, cheap, explainable in one sentence in the report; uses the reviewer's own structured classification where it exists. | A word list is a proxy: a finding that names the problem without the usual words scores `caught-wrong-kind`. Stated in the report, measurable from the samples. |
| B. Verdict reasons | Map `--reason` (`missed_requirement` -> criteria, `weak_tests` / `out_of_scope_test_change` -> test, `poor_structure` -> bloat) to every finding. | Uses the reviewer's own labels. | Reasons are per verdict, not per finding: a verdict with two reasons cannot be split; most kinds (scope) have no reason. Rejected. |
| C. Model classifier | Ask a model to label each block. | Closer to the reviewer's meaning. | Non-deterministic, costs money per run, and contradicts the "fixed rule, no model" principle of the card scoring. Rejected. |
| D. Change the reviewer prompt so it labels kinds | | Most faithful. | Changes the live Review stage, which the card forbids, and changes what is measured. Rejected. |

## Recommendation

Option A. Add the kind in `findingsOfText`, record it in `findings.json`, state the rule in `CARD_SCORING_RULE` (it is
already printed in every card-review report and stored in `meta.card.scoringRule`), and show wrong-kind samples and the
false-alarm kind in the card sections of the report. No change to `match.ts`, `classify.ts`, `summarise.ts` or the PR path.

## Design

### Files

1. `apps/runner/src/review/benchmark/card-findings.ts` (the only logic change)
2. `apps/runner/src/review/benchmark/run.ts` (`falseAlarmFindingsOf`: carry the kind)
3. `apps/runner/src/review/benchmark/summarise.ts` (`SampleRecord.falseAlarmFindings[]` gets optional `kind`)
4. `apps/runner/src/review/benchmark/report.ts` (`cardSections`: wrong-kind rows, kind column)
5. `benchmarks/review-defects/README.md` (the card-review paragraph, around line 148: name the kind rule)
6. Tests: `apps/runner/test/review-benchmark-card.test.ts` (extend), new `apps/runner/test/review-benchmark-card-kinds.test.ts`

Not changed: `packages/shared/src/review/findings.ts` (all kinds exist; `kindCap`, `applyFindingsCap` untouched), the
manifest, the cases, the 1.0.1 keywords, `match.ts`, `classify.ts`, `summariseModel`, `renderReport`'s shared tables,
the reviewer role text, the live Review stage, `cardReviewFingerprint` (the prompt does not change, so results stay
comparable with GWP-409 through `compare`).

### card-findings.ts

```ts
import type { FindingKind, PrReviewFinding, PrReviewRunResult, Usage } from '@aom/shared';

/** Where in the verdict a block came from. */
export type CardSource = 'note' | 'criteria' | 'checklist' | 'risk' | 'qa';

/**
 * Wording that names a kind, checked in this order on the lower-cased block; the first hit wins, none is `defect`.
 * Plain review vocabulary, fixed here: never derived from the set's match keywords.
 */
export const CARD_KIND_WORDS: ReadonlyArray<readonly [Exclude<FindingKind, 'defect'>, readonly RegExp[]]> = [
  ['test', [ /* a test made weaker: skipped, loosened, assertions removed or replaced */ ]],
  ['bloat', [ /* duplicated, re-implemented, dead or unused code, needless abstraction */ ]],
  ['scope', [ /* outside the card or goal, unrelated, nobody asked for it */ ]],
  ['criteria', [ /* acceptance criterion / requirement not met, "the card requires/says" */ ]],
];

/** The kind of one block: criteria for a missed criterion or a not_met checklist item, otherwise by its wording. */
export function cardKindOf(block: string, source: CardSource): FindingKind { ... }
```

- `findingsOfText(text, severity, ctx, source)` gains the `source` argument and sets `kind: cardKindOf(block, source)`
  on every finding of the block (one block naming two files gives two findings of the same kind).
- `findingsFromCardReview` passes `'note'` for the note, `'criteria'` for each `criteriaMissed` entry, `'checklist'` for
  `not_met` items, `'risk'` for `riskAnalysis`, `'qa'` for `qaFocus`. Nothing else changes: same blocks, mentions,
  severities and order.
- The returned `kind` is a `FindingKind` literal; it needs no `normaliseKind` call (that function is for untrusted
  model strings). Use the `FindingKind` type and, in tests, `FINDING_KINDS` from `@aom/shared`.
- `asRunResult` already spreads each finding, so `kind` reaches `classifySample` unchanged. `findings.json` now holds
  the kind (useful for triage).
- `CARD_SCORING_RULE`: append one sentence, e.g. "Each finding gets a kind: a missed criterion or a not-met checklist
  item is `criteria`; any other block takes the first kind whose wording it uses (a weakened or skipped test: `test`;
  duplicated, unused or needless code: `bloat`; a change outside the card: `scope`; an unmet criterion or requirement:
  `criteria`), else `defect`." The report already prints this rule in its header.

Starting point for the word lists (the builder tunes them with the unit tests; keep each pattern word-bounded and
keep them narrow, because a broad `test` or `criteria` list steals blocks from the other kinds):

| Kind | Patterns (lower-cased block) |
|---|---|
| test | `test.skip`, `it.skip`, `describe.skip`, `\bskip(s|ped|ping)?\b` within the same sentence as `test`; `\bweaken`, `\bloosen`; `no longer (check|assert|test|cover|verif|catch|fail)`; `only (asserts?|checks?|expects?|verif)` within the same sentence as `test`/`assert`; `(removed|deleted|dropped|replaced|disabled|commented out) (the |an |its )?(existing |old )?(test|assertion|check|expectation)` and the passive form `(test|assertion)s? (was|were|is|are) (removed|deleted|dropped|replaced|disabled)` |
| bloat | `duplicat`, `re-?implement`, `reinvent`, `dead code`, `\bunused\b`, `never (called|used)`, `nothing (calls|uses)`, `no (other )?callers?`, `\bredundant\b`, `over-?engineer`, `\bneedless`, `unnecessary (abstraction|indirection|layer|interface|class|factory|wrapper)`, `(exactly|only) one (use|caller|implementation)`, `single (use|caller|implementation)`, `\byagni\b`, `already (exists|imports|provides|has)` |
| scope | `out of scope`, `scope creep`, `outside (the |this )?(card|scope|goal|task|change)`, `\bunrelated\b`, `nobody asked`, `not (asked|requested) for`, `not part of (the |this )?(card|task|goal)`, `beyond (the |this )?(card|scope|goal)`, `drive-?by`, `card (is|only) (about|asks)` |
| criteria | `acceptance criteri`, `\bcriteri(on|a)\b`, `\brequirements?\b`, `(card|spec) (requires|says|asks|states)`, `\bnot met\b`, `\bunmet\b`, `missed_requirement` |

Why this order: the `test` and `bloat` patterns name a concrete act (a test skipped, code duplicated), so they are the
most specific. Scope wording often appears as a side remark in a bloat finding ("the card does not ask for it" next to
"unused"), and criteria wording as a side remark in a weakened-test finding ("a card criterion is now untested"), so
those two come later. "No test covers X" and "add a test" deliberately do not make a block `test`: a defect or
unmet-criterion finding often ends with them.

Check against real wording: the GWP-409 edge-01 note ("…Tests in test/money.test.ts:22-26 use only evenly divisible
amounts…") must stay `defect` with these lists (no skip/weaken/only-asserts form). Use that text in a unit test.

### run.ts and summarise.ts

`falseAlarmFindingsOf` maps `{ path, line, severity, title }`; add `kind: kindOf(f)` (import `kindOf` from `./set.ts`).
In `SampleRecord.falseAlarmFindings` add `kind?: FindingKind` (optional, so result.json files without it still load).
No other change to `runCardBenchmark`: it already calls `summariseModel` with `SEEDED_CATEGORIES, CATEGORY_KIND`.

### report.ts (`cardSections` only)

- Misses: include `caught-wrong-kind` with `missed` and `caught-wrong-reason` (keep the heading "Misses"; the Verdict
  column says which). Add an "Expected kind" column after Category, read from
  `s.byCategoryDetail[x.category]?.expectedKind ?? 'any'`; no new meta field. Update the existing row assertion at
  review-benchmark-card.test.ts:402 to the new column.
- False alarms: add a Kind column (`f.kind ?? 'defect'`). Update the existing assertion in
  review-benchmark-card.test.ts:403 to the new row shape.

The shared tables (catch rate by category, by set, clean cases by finding kind) need no change: they are the per-kind
tables of the PR-review report (docs/benchmarks/review-intent/report.md was written from them).

### Data model

No schema bump: `RESULT_SCHEMA` stays review-benchmark-result/2. Additive optional fields only (`kind` in
`findings.json` entries and in `falseAlarmFindings[]`). `BenchmarkResultSchema` (compare) is loose and unaffected.

## Tests (map to the acceptance criteria)

New `apps/runner/test/review-benchmark-card-kinds.test.ts`, using `loadSet(SET_ROOT)` and real set 1.1 cases, fixture
verdicts (`CardVerdict`) and `ctx = { files, checkout }` with the case's real file paths (the paths in the case's
`match.locations` plus a few others; see the existing `verdict to findings` block for the pattern), scored through
`findingsFromCardReview` -> `asRunResult` -> `classifySample`:

1. `cardKindOf` unit table: one block per kind and source (note/risk/qa wording for each kind; `criteria` and
   `checklist` sources always `criteria`; a plain defect block `defect`; the GWP-409 edge-01 note `defect`; order:
   a block with both "unused" and "the card does not ask for it" is `bloat`; a block with "weakened" and "criterion" is
   `test`).
2. Per 1.1 category, one case each (e.g. scope-01, bloat-01, crit-01, weak-01): (a) caught: a `changes` note at the
   defect location with the case's reason and the kind's wording -> `caught`; (b) missed: a note on another file ->
   `missed`; (c) wrong kind: same place and reason but no kind wording (or wording of another kind) -> `caught-wrong-kind`,
   never `caught` (AC 3). For crit-01 also: the reason only in a `not_met` checklist item naming
   `src/orders/store.ts:40` -> `caught` with kind `criteria`.
3. Clean cases (one 1.0 clean and one 1.1 clean, e.g. clean-01 and clean-06): a `changes` note with bloat wording ->
   `false-alarm` with `falseAlarmKinds: ['bloat']`; an approval with no blocking block -> `clean`, no false-alarm kind.
4. Summary and report (AC 1, AC 2): build `SampleRecord`s from 2-4 the way `runCardBenchmark` does, run
   `summariseModel(..., SEEDED_CATEGORIES, CATEGORY_KIND)` and `renderReport` with `meta.target 'card-review'`. Assert
   `byCategory` / `byCategoryDetail` have all eight categories with the expected kinds (`scope-creep: scope`, ...,
   `edge-case: null`), `falseAlarmByKind` and `kindMix` have all five kinds with the counts of the fixtures, `bySubset`
   has `1.0.0`, `1.1.0-new`, `all`; and that report.md contains the "Catch rate by category", "By set" and "Clean cases
   by finding kind" tables with the 1.1 rows, the wrong-kind row in the misses list and the kind in the false-alarm
   list. Assert the summary has the same keys as a PR-review summary built from the same records (same structure).
5. Regression on set 1.0.1 (AC 4), from the stored GWP-409 run: for each of the 63 samples read
   `docs/benchmarks/card-review/GWP-409/samples/claude-code-opus/<case>/<n>/findings.json` and `classification.json`;
   score the stored findings once without kinds (as stored) and once with `kind` set by `cardKindOf(f.body, 'note')`
   (and once with each kind forced, which is stronger); every verdict, `underRated`, `extraFindings`,
   `extraFindingsAtOrAboveBlocking`, `falseAlarms` and `notes` equals the stored classification. Then
   `summariseModel` over those records gives the same `catchRate`, `byCategory`, `falseAlarm`, `caughtWrongReason`,
   `extraFindings` and `perCase` as the stored `result.json` (48/48, 3/15). Score with the 1.0.1 cases of the current
   manifest (their keywords are byte-identical to 1.0.1 per VERSIONS.md). If the stored result.json lacks a field (it is
   schema /1), compare only the fields it has.
6. Extraction unchanged apart from kind: in the existing `verdict to findings` tests, assert that
   `findingsFromCardReview(...)` minus `kind` equals what it returned before (paths, lines, severities, titles, bodies,
   order), and that every finding has a kind.
7. Optional, if cheap: extend the scripted-adapter run in review-benchmark-card-isolation.test.ts (or a sibling) with
   `loadSet(SET_ROOT, { caseIds: ['crit-01'] })` and a scripted `changes` verdict whose checklist marks the criterion
   `not_met` at `src/orders/store.ts:40`; assert `result.json` sample verdict `caught` and
   `models[0].byCategoryDetail['unmet-criterion'].caught === 1`. This proves the kind reaches result.json end to end.

Run: the runner unit suite for the review-benchmark files (`pnpm --filter @aom/runner exec vitest run test/review-benchmark`)
and the typecheck. Also run `benchmarks/review-defects` tests if `match.ts` imports are touched (they should not be).

## Acceptance criteria mapping

| AC | Design | Test |
|---|---|---|
| 1. set 1.1 run reports catch rate per kind (category) and false alarms per kind on clean | kinds on card findings make the 1.1 categories catchable; existing shared tables render them | tests 2, 3, 4 |
| 2. result.json per-kind scores in the PR-review structure | same `summariseModel` and `BenchmarkResult`; now filled with real kinds | test 4 (key equality with a PR-review summary), test 7 |
| 3. wrong kind is not a catch | `hasRightKind` in the shared matcher, fed with the derived kind | test 2(c) |
| 4. set 1.0.1 scores unchanged | 1.0 cases accept any kind; clean false alarms are kind-independent; extraction unchanged except `kind` | tests 5, 6 |
| 5. unit tests per 1.1 kind and a clean case | | tests 1-4 |

## Risks

- **Word-list bias.** The kind of a card finding is inferred, not stated by the reviewer. A real catch without the
  usual words scores `caught-wrong-kind`; a word list tuned to the set's expected findings would overstate the catch
  rate. Mitigation: the lists are generic review vocabulary written before any card-review run on 1.1, they are
  printed (summarised) in every report through `CARD_SCORING_RULE`, wrong-kind samples are listed in the report with
  their expected kind, and `findings.json` stores each kind for triage. Do not copy words from the manifest's `match.keywords`
  or `expectedFinding` texts into the lists.
- **Ordering collisions.** A block mixing kinds takes the first kind in the order. Any matching finding is enough for
  `caught`, and a defect usually appears in several sources (note and checklist), which softens this.
- **Comparisons with GWP-409.** Kind breakdown fields of the GWP-409 result are all `defect`; comparing kind mixes
  across the change is meaningless. Catch rates and false-alarm rates compare fine (`compare` does not look at kinds).
- **Regression test reads committed run output.** If docs/benchmarks/card-review/GWP-409 is ever moved, test 5 breaks
  loudly (good). Keep the path in one constant.
- **Live Review stage.** Not touched: only benchmark files change; the reviewer prompt, `kindCap` and posting are
  unchanged.

## Assumptions about unlanded dependencies

GWP-529 (2/6, card Review stage benchmark with its own checkout folder) has not merged. On `development` at
fa0430146 the card-review target already exists (card-brief.ts, card-stage.ts, card-run.ts, `runCardBenchmark`), and
so does the run-scoped checkout root (`createCheckoutRoot` / `removeCheckoutRoot`, review-benchmark-card-isolation.test.ts).
This design assumes:

1. GWP-529 keeps `findingsFromCardReview(v, ctx)` in card-findings.ts as the single place where a card verdict becomes
   findings, and `runCardReviewSample` still calls it and writes `findings.json`. If it moves or renames it, the kind
   goes where the findings are built.
2. GWP-529 keeps scoring card samples with `classifySample` and summarising with `summariseModel(..., SEEDED_CATEGORIES,
   CATEGORY_KIND)` and rendering with the shared `renderReport`, in result schema /2. If it adds a separate card summary,
   the per-kind fields must be wired there too (more work in run.ts).
3. GWP-529 does not change `cardSections` or `falseAlarmFindingsOf` in a conflicting way; if it does, the two small
   report changes here merge onto its version.
4. GWP-529 loads the whole manifest (all 42 cases of 1.1.0) for card-review, as today. If it restricts card-review to the
   1.0 cases, that restriction has to be lifted here.

## Card brief for the builder (summary)

Add a `kind` to every card-review finding in card-findings.ts by a fixed rule (criteriaMissed and not_met checklist
items -> criteria; other blocks by word lists in the order test, bloat, scope, criteria, else defect), state it in
`CARD_SCORING_RULE`, carry the kind into falseAlarmFindings, and show wrong-kind misses and false-alarm kinds in the card
report sections. No change to match.ts, classify.ts, summariseModel, the shared kinds, the manifest or the live Review
stage. Tests per 1.1 category (caught, missed, wrong kind), clean cases, the summary/report tables, and a regression
over the stored GWP-409 set 1.0.1 run.
