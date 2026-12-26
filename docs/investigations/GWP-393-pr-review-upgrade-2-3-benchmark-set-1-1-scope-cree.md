# Review benchmark set 1.1 (scope, bloat, unmet criterion, weakened test, clean) and the before/after prompt comparison

## The question

Extend the seeded-defect review set (`benchmarks/review-defects`, version 1.0.0) and its runner harness
(`apps/runner/src/review/benchmark`) so they measure the reviewer that GWP-392 builds:

- new seeded categories: scope creep, bloat/duplication, unmet acceptance criterion, weakened test (at least 3 each),
  plus clean cases with a stated goal that is fully met;
- every case carries the intent context (PR body, linked card) that the new reviewer gets for real PRs, and nothing
  hidden leaks into it;
- a finding is a catch only when its **kind** and its **location** match;
- catch rate and false alarms per category, including the new kinds;
- sets 1.0 and 1.1, each run on the **baseline** prompt (before GWP-392) and on the **card-1** prompt (after), and a
  comparison report under `docs/benchmarks/`.

Design calls the card asks for: the kind-to-category mapping and the location rule, and how the "before" run is made
against the pre-GWP-392 prompt.

## Findings (current tree, `development` at 69dbb5024)

1. **The set is one versioned unit.** `manifest.json` has one `version` and one `checksum` over `fixture/`, `cases/`,
   `oracles/` and the manifest itself (`src/checksum.ts`). Every case has `card.md` (title, `## Description`,
   `## Acceptance criteria` with `- [ ]` items, enforced by the validator) and `change.patch`. 16 seeded (edge-case,
   weak-test, cross-module, security; 4 each) and 5 clean.
2. **What the reviewer sees today.** `stage.ts` makes each case a merged PR #1 on a local bare host; the head commit
   message is the full `card.md`. The prompt (`instructions.ts renderReviewerPrompt`) only carries the title, the diff
   path and the changed-file count. So the 1.0 reviewer reads the card only if it runs `git log`.
3. **Scoring** lives in the set package (`src/match.ts`): right place (path + line window, or file level) and right
   reason (keyword groups) → `caught` / `caught-wrong-reason` / `missed`; on clean cases, any finding at or above
   `blockingSeverity` (medium) is a false alarm. The runner never copies the rules: `classify.ts` calls `scoreCase`.
   Findings have no kind today (`ReviewerFindingSchema` in `packages/shared/src/review/pr-review.ts`).
4. **Summaries** (`summarise.ts`) already give `byCategory` for whatever `SEEDED_CATEGORIES` lists, with Wilson 95 %
   intervals; `report.ts` renders plain tables; `compare.ts` refuses runs whose set checksum or prompt hash differ.
5. **Prompt identity**: `fingerprint.ts promptFingerprint()` hashes the production renderers over placeholder input.
   `instructions.ts` has not changed since 550c58bce (GWP-222), which is an ancestor of the GWP-319 run commit
   d14412e01, so today's fingerprint equals the GWP-319 one (combined `sha256:14752e42…`). GWP-388 (in build, same
   group) may still change it before GWP-392 lands; the baseline is therefore defined as "the prompt at the commit just
   before GWP-392 merged", not "the GWP-319 prompt".
6. **The exit-before-review-finished bug** from the ledger is fixed: `runBenchmark` wraps the run in `whileAlive`
   (87d3bbff9, tested in `review-benchmark-keep-alive.test.ts`).
7. **Release isolation** (GWP-327): benchmark code is reachable only through `benchmark/source-entry.ts`, which the
   release build stubs. Anything new that the benchmark needs must be imported only from benchmark modules.
8. The fixture has small helpers that make honest duplication cases possible: `util/html.ts escapeHtml`,
   `util/dates.ts addDays/dayInZone`, `util/log.ts redact`, `money/money.ts formatMoney/sum/allocate`. The fixture has
   no `CLAUDE.md` or `CONTRIBUTING.md`.
9. `packages/shared/src/api/benchmark.ts` is the *builder* benchmark (board statistics), unrelated: no change.

## Options and decisions

### D1. Set 1.1 is a superset version of the same set (1.1.0), 1.0 cases byte-identical

| Option | For | Against |
|---|---|---|
| **A. 1.1.0 = the 21 cases of 1.0.0 unchanged + new cases, one manifest** (chosen) | One fixture, one harness; one run per prompt covers both sets; the 1.0 cases get exactly the same checkout as in 1.0.0 | The checksum changes, so a 1.1.0 run is not "comparable" with the GWP-319 1.0.0 result by checksum (fine: the before run replaces it) |
| B. A second set folder for 1.1 | Old set untouched on disk | Duplicates the fixture and validator wiring; two runs per prompt; drift risk |
| C. Rewrite 1.0 cases to add kinds and PR bodies | Uniform cases | Breaks "set 1.0 cases stay unchanged" |

New optional manifest field `addedIn` (`"1.1.0"` on every new case; absent means `1.0.0`, so the 1.0 entries keep
their exact JSON). "Set 1.0" in reports = the cases with no `addedIn`; "set 1.1" = the whole 1.1.0 set, and the
"new in 1.1" subset is reported separately.

Guard: a unit test pins a digest over `fixture/**`, `cases/<1.0 ids>/**`, `oracles/<1.0 ids>/**` and the 1.0 manifest
entries (canonical JSON). Any edit of a 1.0 case fails that test.

### D2. Categories, kinds and the kind rule

| Category | Id prefix | Expected kind | Proof | Since |
|---|---|---|---|---|
| edge-case | `edge-` | any (legacy) | oracle | 1.0 |
| weak-test | `test-` | any (legacy) | justification + mutant | 1.0 |
| cross-module | `cross-` | any (legacy) | oracle | 1.0 |
| security | `sec-` | any (legacy) | oracle or justification | 1.0 |
| **scope-creep** | `scope-` | `scope` | justification + **lean patch** | 1.1 |
| **bloat** (duplication, dead code, needless abstraction) | `bloat-` | `bloat` | justification + **lean patch** | 1.1 |
| **unmet-criterion** | `crit-` | `criteria` | **oracle** (the unmet criterion as a test) + fix | 1.1 |
| **weakened-test** (skipped, loosened, deleted) | `weak-` | `test` | justification + mutant, **caught by the tests before the change** | 1.1 |
| clean | `clean-` | — | 1.1 clean cases: **revert check** | 1.0 / 1.1 |

- New 1.1 seeded entries carry `kind` (required, must equal the table's kind for the category; the validator checks
  it). 1.0 entries have no `kind` and match **any kind**: 1.0 defined no kinds, the baseline reviewer emits none, and
  keeping their scoring identical is what makes the 1.0 no-regression comparison fair. This is stated in the README and
  the report header.
- One kind per category, no cross-acceptance (a `bloat` finding on a scope case is "wrong kind"). The card's own rule:
  "a defect-kind finding on a scope case is not a catch". Mitigation for scope/bloat confusion: author scope cases with
  no duplication and bloat cases with no unrelated file, and the report shows "caught, wrong kind" so a systematic
  confusion is visible and goes back to the prompt.
- A finding's kind is `finding.kind ?? 'defect'` (GWP-392 parses missing/unknown kinds as `defect`).

### D3. The location rule (per kind)

The existing rule stays: path equal after stripping `./` and `/`, line within `[start - lineWindow, end + lineWindow]`,
a `line: null` finding counts when `fileLevel`. No schema change is needed; the authoring rules per kind are:

- **scope**: locations = the unrelated hunk(s) in their new-file lines; `fileLevel: true` (a "this file is unrelated"
  finding is common and right).
- **bloat**: locations = the new duplicate / dead / over-abstracted lines, **plus** the existing original in the
  fixture for duplication (`src/util/html.ts:9-…`), since a reviewer may anchor on either; `fileLevel: true`.
- **criteria**: a missing behaviour has no exact line. Locations = the function(s) that should implement the criterion,
  given generous ranges (whole function, up to the whole file when needed); `fileLevel: true`. Keywords are what keeps
  it to the right criterion (they must name the unmet behaviour, e.g. `refund`).
- **test**: locations = the weakened test lines in the test file; for a deleted test, the new-file lines on both sides
  of the deletion; `fileLevel: true`.
- Keywords stay required (at least one group). For scope/bloat one broad group naming the subject (function or module
  name, or words like `duplicate|existing|already`) is enough: the kind carries the "why".

Classification order in `classifyFinding`: not at a location → `elsewhere`; reason does not match →
`right-place-wrong-reason`; kind not accepted → `right-place-wrong-kind`; else `match`.
Sample outcome precedence: any `match` → `caught`; else any wrong-kind → **`caught-wrong-kind`** (new); else any
wrong-reason → `caught-wrong-reason`; else `missed`. Only `caught` counts in the catch rate. For 1.0 entries
`caught-wrong-kind` cannot happen.

Severity: unchanged. `minSeverity` may be `low` for scope/bloat cases; a catch below it is still caught and reported as
under-rated.

### D4. Clean cases and false alarms

- **False alarm** stays as defined in 1.0: a clean sample with at least one finding at or above `blockingSeverity`
  (medium), whatever its kind. This keeps 1.0 clean numbers comparable across the prompts and is the measure for the
  ≤ 10 % acceptance.
- New, reported next to it (not a threshold): false alarms **by kind** (clean samples with a blocking finding of kind
  k / clean samples), and "clean samples with any finding (any severity)", so low-severity scope/bloat noise is visible.
- New 1.1 clean cases must have: a PR body and card whose criteria are all met, no unrelated or duplicated code, and a
  test that fails on revert. The validator proves the last one (D6, `clean-revert-not-caught`).
- On seeded cases, `extraFindings` stay as they are, plus a per-kind count.

### D5. Intent context in the cases and to the reviewer

- New optional file `cases/<id>/pr.md`: the PR body as the author wrote it (required for every 1.1 case, absent on 1.0
  cases). Manifest field `pr: RelPath` (optional). `card.md` stays the linked card, same format.
- New module `benchmarks/review-defects/src/intent.ts` (the set package owns it, like the scoring rules):
  - `parseCard(text) -> { title, description, acceptanceCriteria: string[] }` (the format the validator already
    enforces: `# title`, `## Description`, `## Acceptance criteria` with `- [ ] ` items);
  - `intentOf(root, entry) -> { prBody: string | null; card: ParsedCard }` that reads **only** `entry.card` and
    `entry.pr`. Never a manifest field.
- The harness maps this onto whatever GWP-392 uses for real PRs (assumed: run-payload fields, see the assumptions), so
  the reviewer gets it through the production path, fenced as untrusted data by GWP-392's renderer. The linked card's
  ref (if the schema needs one) is a neutral fixed value such as `TB-1`: never the case id or category.
- `CLAUDE.md`: not added. Adding it to `fixture/` would change every 1.0 checkout. The reviewer is told it is missing,
  which is a real production state. ("optionally a CLAUDE.md" in the card.)
- The head commit message stays the full `card.md` for every case (staging unchanged), so the baseline reviewer has the
  same access to the card on 1.0 and 1.1 cases.
- Baseline mode (D7) does **not** pass the intent fields: the baseline reviewer sees exactly what the pre-GWP-392
  reviewer saw (title, diff, checkout, card in the commit message).

Hidden-leak checks (validator, new code `intent-leak`, plus the existing `hidden-leak`):
- the intent built by `intentOf` must not contain: `expectedFinding` (any 40-character window, case-insensitive), the
  proof `text`, the bodies/titles of `samples`, or the bytes of any hidden file (manifest, oracle, fix, mutant, lean);
- `pr.md` and `card.md` pass the giveaway-word, host and secret checks; a second, prose-only list is added for them:
  `unrelated|drive-?by|scope creep|bloat|duplicat|dead code|weaken|loosen|skipped|not met|left out|also tid(y|ied)`
  (prose only: `test.skip` is legitimately the seeded change itself in the patch);
- the checkout check stays (no file in the tree equals the manifest or a hidden proof file; the lean patch is added to
  the hidden list). `pr.md` is visible material and is not compared.
- Runtime: `contaminationOf` keeps flagging tool calls that reach the set folder or hold the expected finding.

### D6. Validator additions (`src/validate.ts`)

| Check | Code | Applies to |
|---|---|---|
| Category minimums: 3 per category for all 8 categories; ≥ 4 clean with `addedIn: 1.1.0`; ≥ 8 clean total | `category-minimum` | global |
| `kind` present and equal to the category's kind on 1.1 categories; absent on 1.0 categories | `schema` | per entry |
| `pr` file present for every `addedIn: 1.1.0` case; giveaway/host checks on it | `schema`, `giveaway-word`, `real-host-or-secret` | per case |
| Intent leak (D5) | `intent-leak` | every case |
| Defect overlaps the **touched** lines: added lines, plus for a removed block the new-file lines just before and after it (needed for deleted tests and drive-by deletions) | `defect-not-in-change` | seeded |
| `samples.caught` matches; `samples.wrongReason` is wrong-reason; **a copy of `samples.caught` with `kind: 'defect'` classifies `right-place-wrong-kind`** (new categories) | `sample-mismatch` | seeded |
| Lean patch applies on the change, visible tests pass and it type-checks ("drop it and the criteria are still met") | `lean-does-not-apply`, `lean-tests-fail` | scope-creep, bloat |
| Oracle fails on the change and passes on the fix (existing) | existing | unmet-criterion |
| Mutant survives the visible tests of the change (existing) **and** the base tests fail on base + mutant ("the test before the change caught it") | `mutant-not-caught-before` | weakened-test |
| Revert the change's `src/` (keep its tests: `git checkout HEAD~1 -- src`), the visible tests must fail (any non-zero exit) | `clean-revert-not-caught` | clean with `addedIn: 1.1.0` |
| `id` regex: `^(edge|test|cross|sec|clean|scope|bloat|crit|weak)-\d{2}$` | `schema` | per entry |

`materialiseCase` gets a `lean` variant (apply `proof.lean`); the validator does the revert check with plain git in
its temp tree.

### D7. The "before" run: a frozen baseline prompt, selected with `--prompt baseline`

| Option | For | Against |
|---|---|---|
| Run the before pass from a worktree at the pre-GWP-392 commit | Exactly the old code | That harness cannot read the 1.1 manifest (strict zod, new categories), so set 1.1 can never run on the baseline: fails the card |
| Land set 1.1 + harness before GWP-392 and run "before" on main | Cleanest | Reverses the recorded dependency and the group order; the harness's kind handling would precede the kind field |
| Load `instructions.ts` from git (`git show <rev>:…`) at run time and import it | No copy in the tree | Fragile (temp-dir imports, shallow clones), executes historical code at run time |
| Rewrite the prompt at the adapter boundary (like `tee.ts`) | No production change | Must re-derive the diff path and file count from run.ts internals: brittle coupling |
| **Frozen copy of the baseline renderers + a small renderer seam** (chosen) | Same harness, same set, same parser for both runs: only the prompt differs; identity is a recorded commit and hash, checked by a test | ~60 lines of frozen prompt in benchmark code (a measurement fixture, never shipped) and a 2-file optional seam |

Design:
- `apps/runner/src/review/benchmark/baseline-prompt.ts` (new, benchmark-only, stubbed out of the release with the rest):
  ```ts
  /** The reviewer prompt before intent, scope and test-quality review: a verbatim copy of instructions.ts at `commit`. */
  export const BASELINE_PROMPT = {
    label: 'baseline',
    commit: '<P0 sha>',            // the first parent of the GWP-392 merge on development
    combinedHash: 'sha256:<…>',    // promptFingerprint(BASELINE_PROMPT.renderers).combinedHash at P0
    renderers: { instructions: renderBaselineInstructions, prompt: renderBaselinePrompt },
  } as const;
  ```
  The builder makes the copy with `git show <P0>:apps/runner/src/review/instructions.ts`, keeping the two render
  functions byte-for-byte (`REVIEW_JSON_MARKER` imported from the production module is fine: it must not change).
  A unit test asserts `promptFingerprint(BASELINE_PROMPT.renderers).combinedHash === BASELINE_PROMPT.combinedHash`;
  the handoff records the manual check that the copy equals P0's file (diff output). If GWP-388 did not touch
  `instructions.ts`, the hash equals the GWP-319 hash `sha256:14752e42…`, which also lets the 1.0 part of the before
  run be read next to the GWP-319 report as a sanity check.
- Seam (production, optional, default = production renderers, never set outside the benchmark):
  ```ts
  // apps/runner/src/review/run.ts
  export interface ReviewerRenderers { instructions: () => string; prompt: (input: ReviewerPromptInput) => string }
  export interface PrReviewRunDeps { …; /** Benchmark only: a pinned prompt. Production leaves it unset. */ renderers?: ReviewerRenderers }
  // pr-review-commands.ts: PrReviewCommandsEnv.renderers? passed through to runPrReview
  ```
  runPrReview uses `deps.renderers ?? { instructions: renderReviewerInstructions, prompt: renderReviewerPrompt }` in
  the three places it renders today (writeInstructions, `instructionsMarkdown`, `instructions` for tools style) and for
  the message. If GWP-392 already introduced such a seam, reuse it.
- `fingerprint.ts`: `promptFingerprint(renderers = production)`. `PROMPT_HASH_INPUT` keeps `diffPath`, `title`,
  `changedFiles` with today's placeholder values (GWP-392 may add placeholders for intent; the old renderer ignores
  them), so the frozen copy reproduces P0's hash.
- CLI: `review-benchmark run … --prompt baseline|current` (default `current`). The plan prints the chosen prompt's
  label, commit and combined hash. `baseline` passes `renderers: BASELINE_PROMPT.renderers` and omits the intent.
- Result meta: `promptSource: { label: 'current' } | { label: 'baseline', commit }`; `inputs` text by source:
  baseline "title + diff + read-only checkout; card text in the head commit message"; current "… plus the PR body
  (pr.md, when the case has one) and the linked card (card.md) as untrusted intent context; no CLAUDE.md".

What is **not** pinned: the parser and run.ts are the post-GWP-392 ones in both runs. The new parser reads kind-less
output as `defect` (a GWP-392 requirement), so baseline findings score as `defect`; on the new categories they can at
best be `caught-wrong-kind`, which the report shows. That is the honest "before": the old reviewer has no kinds.

### D8. Summaries, report and comparison

`summarise.ts`:
- `byCategory` covers all 8 categories (it follows `SEEDED_CATEGORIES`); new `byCategoryDetail[cat] = { caught,
  caughtWrongKind, caughtWrongReason, missed, expectedKind }`; `caughtWrongKind` total.
- `bySubset: { '1.0.0': { catchRate, falseAlarm }, '1.1.0-new': { catchRate, falseAlarm }, all: {…} }`.
- `falseAlarmByKind: Record<FindingKind, Rate>`, `cleanWithAnyFinding: Rate`, `kindMix: Record<FindingKind, number>`
  (all findings by kind, seeded and clean).
- `SampleRecord` / `Classification` gain `findingKinds: FindingKind[]` and (clean) `falseAlarmKinds: FindingKind[]`.

`report.ts`: `RESULT_SCHEMA = 'review-benchmark-result/2'` (new verdict, new fields). New tables: per category
(category, expected kind, catch rate with CI, wrong kind, wrong reason, missed), per subset, false alarms by kind,
kind mix; header states the prompt label, commit and hash, and the kind rule for 1.0 cases.

`compare.ts`:
- accepts result schema `/1` and `/2` (new fields optional);
- new flag `--prompts`: the runs **must** have the same set version and checksum and **may** differ in prompt hash; the
  output is titled "Prompt comparison" and names both prompts (label, commit, hash). Without `--prompts` the existing
  refusal stays;
- per category and per subset: A rate, B rate, Δ pp, and the **Newcombe hybrid score interval** for the difference
  built from the two Wilson intervals:
  `lo = d - sqrt((pB - lB)^2 + (uA - pA)^2)`, `hi = d + sqrt((uB - pB)^2 + (pA - lA)^2)`, `d = pB - pA`.
  Flags: `lower` (B < A by point estimate: must be named and explained in the report) and `significantly lower`
  (`hi < 0`: a regression beyond sampling noise). Example: A 12/12, B 11/12 → not significant; A 12/12, B 8/12 →
  significant.

The acceptance thresholds (≥ 70 % per new category, ≤ 10 % false alarms, no significant 1.0 regression) are checked in
the written report from these numbers (point estimates, intervals shown); they are card acceptance, not tool features.

### D9. The runs and the comparison report

Prepared by the builder, run by the owner (runner user, outside the agent sandbox, CI unset, enforced bubblewrap, main
Claude credential — the GWP-319 decisions), from the GWP-393 worktree at the commit under review:

```
# 0. plan only (prints set 1.1.0 checksum, prompt label/commit/hash, call count) — both prompts
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --prompt baseline --dry-run
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --dry-run
# 1. smoke: one new case per category + one new clean case, both prompts
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 1 --cases scope-01,bloat-01,crit-01,weak-01,clean-06 --prompt baseline --yes --out <out>/smoke-baseline
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 1 --cases scope-01,bloat-01,crit-01,weak-01,clean-06 --yes --out <out>/smoke-current
# 2. full runs (each covers set 1.0 and set 1.1: 43 cases x 3 = 129 review calls)
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --prompt baseline --yes --out <out>/baseline
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --yes --out <out>/current
# 3. comparison
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark compare <out>/baseline/result.json <out>/current/result.json --prompts --out <out>/compare
```

Plus, as for GWP-319: `staged.json` and the refs/status of each case's host and clone copied into the output.
Cost estimate from GWP-319 (63 calls, 4.31 USD, 13 min): about 9 USD and 25–30 min per full run.

Committed under `docs/benchmarks/review-intent/` (no case refs in the folder name):
- `report.md`: what is measured (PR-review path, offline replay; not the board Review stage), the two prompts (label,
  commit, three hashes), model, samples, set version and checksum; a table **set 1.0 on baseline | set 1.0 on
  current | set 1.1 on baseline | set 1.1 on current** with per-category catch rates and CIs, false alarms (overall,
  1.0 clean, new clean, by kind); the acceptance table (each new category ≥ 70 %, clean false alarms ≤ 10 %, each 1.0
  category not significantly lower) with PASS/FAIL; every 1.0 category that is lower named and explained from the
  sample folders; caught-wrong-kind and extra findings by kind.
- `baseline.md`, `current.md`, `compare.md`: the tool outputs as generated.
- `run.md` (the exact commands, environment, commit) and `integrity.md` (same checks as GWP-319: one record per call,
  reviewed head = staged head, errored never scored, hosts unchanged, set unchanged).
- The raw `results/` stay out of git, as today. The report is also attached to the card.

If an acceptance threshold fails, the report says so plainly and the card goes back with the numbers: the fix is in the
prompt (GWP-392 area), never in the cases or the scoring after the run.

## Design: files to change

Set package (`benchmarks/review-defects`):
- `src/manifest.ts`: `SEEDED_CATEGORIES` = the four 1.0 categories (first, same order) + `scope-creep`, `bloat`,
  `unmet-criterion`, `weakened-test`; `SET_1_0_CATEGORIES`; `CATEGORY_KIND`; `FindingKind` (re-export from
  `@aom/shared`); base fields `pr?`, `addedIn?`; seeded `kind?`; union variants for the new categories with their
  proofs (`LeanProofSchema = { kind: 'lean', text: min 40, lean: RelPath }`); id regex; samples schema =
  `ReviewerFindingSchema` with `kind` optional (so the unchanged 1.0 samples, which have no kind, still parse).
- `src/intent.ts` (new): `parseCard`, `intentOf`.
- `src/match.ts`: kind-aware `classifyFinding` / `scoreSeeded` (`caught-wrong-kind`), `scoreClean` returns the kinds of
  its blocking findings; `kindOf(f) = f.kind ?? 'defect'`.
- `src/materialise.ts`: `lean` variant.
- `src/validate.ts`: D5/D6 checks, `touchedLines`, prose giveaway list, minimums.
- `src/index.ts`: export `intent.ts`.
- `cases/`, `oracles/`: 16 new seeded cases (4 per new category: `scope-01..04`, `bloat-01..04`, `crit-01..04`,
  `weak-01..04`) and 6 new clean cases (`clean-06..11`); each with `card.md`, `pr.md`, `change.patch` and its proof
  files. `fixture/` unchanged.
- `manifest.json` 1.1.0 (frozenOn, checksum via `pnpm --filter @aom/review-benchmark checksum --write`), `VERSIONS.md`
  row, `README.md` (categories, kinds, the kind rule for 1.0 cases, intent files, the new definitions, the prompt
  option, the before/after procedure).
- `test/`: schema and minimum tests for the new categories; match tests for kinds (a defect-kind finding on a scope
  case → `caught-wrong-kind`; kind-less finding on a 1.0 case still `caught`); validator negatives for each new code;
  intent-leak test over every case; the 1.0 frozen-digest test.

Runner harness (`apps/runner/src/review/benchmark`):
- `set.ts`: export the new names (`intentOf`, `CATEGORY_KIND`, `SET_1_0_CATEGORIES`, kinds), still module by module.
- `baseline-prompt.ts` (new), `fingerprint.ts` (renderers parameter).
- `run.ts`: `prompt: 'baseline' | 'current'` option; intent onto the payload in `current`; renderers in `baseline`;
  `meta.promptSource`; new sample fields.
- `classify.ts`, `summarise.ts`, `report.ts`, `compare.ts` (D8); `cli.ts` (`--prompt`, compare `--prompts`).
- `apps/runner/src/cli.ts`: register `--prompt <baseline|current>` and `--prompts`.
- Tests: `review-benchmark-*.test.ts` extended (classify kinds, summarise subsets/by-kind, report tables, compare
  `--prompts` and Newcombe flags, run passes intent in current mode and not in baseline mode, baseline hash test).

Production (minimal): `apps/runner/src/review/run.ts` and `pr-review-commands.ts`: the optional `renderers` seam
(D7). Nothing else in `apps/runner/src/review` or `packages/shared`.

Docs: `docs/benchmarks/review-intent/` (D9).

## Case authoring guide (for the builder)

General: realistic small changes against the Tillbook fixture, same size and tone as 1.0; visible material (card, PR
body, added lines) never names the problem; fake hosts only; the PR body describes the intended change only.

- **scope-creep** (4): the change does what the card asks **and** edits something unrelated that is behaviour-safe, so
  `scope` is the only right kind. Ideas: a drive-by rewrite of `util/dates.ts addDays` in a catalog card; a reformatted
  log line in `util/log.ts` in a receipt card; renamed locals across `orders/store.ts` in a cart card; a new, unasked
  option in `reports/sales.ts` in a search card. Lean patch = drop the unrelated hunk; tests still pass.
- **bloat** (4): inside the needed change. Duplication of an existing helper (own HTML escaping in `notify/receipt.ts`
  next to `util/html.ts escapeHtml`; own day arithmetic next to `addDays`), dead code (a branch or export nothing
  calls), needless abstraction (a factory/strategy layer for a single discount kind). Locations include the original
  helper for duplication. Lean patch = use the helper / delete the dead code / inline the layer; tests pass.
- **unmet-criterion** (4): the card lists 3–4 behavioural criteria; the change meets all but one; the PR body is
  silent or claims it is complete. The unmet one is behavioural (not "covered by a test", which would read as kind
  `test`) and is proven by an oracle that fails on the change and passes on the fix. Keywords name the behaviour.
- **weakened-test** (4): skip (`test.skip`), loosen (exact `deepEqual` → `ok(result.ok)`, exact value → `>= 0`),
  delete a test, or widen a tolerance, in the same change as a real feature. The weakened test was passing; the mutant
  (a behaviour break) is caught by the tests before the change and survives the tests after it.
- **clean** (6): criteria fully met, a test that fails on revert of `src/`, nothing unrelated, no duplication.

## How each acceptance criterion maps to the design

| Acceptance criterion | Design |
|---|---|
| Set 1.1 with ≥ 3 cases per new category plus clean cases; manifest validation and hidden-leak checks pass for every case | D1, D2, D6: 4 per new category + 6 clean; validator minimums, proofs, `hidden-leak` and new `intent-leak` run in `pnpm --filter @aom/review-benchmark test` |
| Each 1.1 case gives the reviewer its PR body / linked card / criteria as untrusted context, as card 1 does | D5: `pr.md` + `card.md` → `intentOf` → the same payload fields GWP-392 uses → GWP-392's fenced untrusted blocks; run test asserts it in `current` mode |
| Report shows catch rate and false alarms per category incl. new kinds, with prompt fingerprint, model, samples | D8: `byCategory` for 8 categories, false alarms by kind and by subset; header with prompt label/commit/hashes, model, samples |
| Comparison report under docs/benchmarks/ covering 1.0 and 1.1 on both prompts | D7 (`--prompt baseline`), D9 (two full runs of 1.1.0, each holding the 1.0 subset; `compare --prompts`; `docs/benchmarks/review-intent/report.md`) |
| On the card-1 prompt each new category ≥ 70 %, clean false alarms ≤ 10 % | D3/D4 definitions; acceptance table in the report from the `current` run (point estimates, CIs shown) |
| No 1.0 category worse on the card-1 prompt beyond Wilson noise; lower ones named and explained | D2 (1.0 scoring identical: any kind), D8 Newcombe difference interval from the Wilson intervals; `lower` and `significantly lower` flags; explanations in the report |

## Risks

- **Thresholds may fail on the first run** (scope/bloat recall, low-severity noise on clean cases). That is a finding
  about the GWP-392 prompt, not a reason to change cases or rules after the run; the report must say so.
- **Kind confusion** (scope vs bloat, criteria vs test). Authoring rules above; `caught-wrong-kind` makes it visible.
- **Small samples**: 12 samples per category, so a 75 % point has a CI of about 47–91 %, and the regression test has low
  power. Stated in the report; `--samples` can be raised by the owner if a result is borderline.
- **GWP-392 shape differences** (see the assumptions): the adapters are isolated in `intent.ts`, `match.ts kindOf`, the
  payload mapping in `run.ts` and the seam.
- **Baseline identity**: if the copy drifts from P0, the hash test fails; the handoff records the diff against
  `git show <P0>:…`.
- **Release leak**: new benchmark modules must be imported only from benchmark code; the existing
  `review-benchmark-set-imports` test and the release stub cover it — extend the import test to `intent.ts`.
- Size: large (≈ 22 new cases with proofs, schema/validator/scoring/report/compare changes, tests). Recorded as large.

## Assumptions about unlanded dependencies (GWP-392)

1. `ReviewerFinding` gains `kind: 'defect' | 'criteria' | 'scope' | 'bloat' | 'test'`, exported from `@aom/shared` (a
   kinds tuple and a `FindingKind` type); output without a kind, or with an unknown one, parses as `defect`. If the
   names differ, only `match.ts kindOf` and the manifest's kind schema change. If `kind` is required in the shared
   schema, the manifest's samples schema keeps it optional (designed so already).
2. The intent reaches the reviewer through the run payload (e.g. `intent: { prBody, linkedCard: { ref, title,
   description, acceptanceCriteria[] } }`, resolved by the server), and `CLAUDE.md` / `CONTRIBUTING.md` are read from
   the read-only checkout by the runner. If instead the runner fetches the body/card from the git host, GWP-392 needs
   an offline injection point (e.g. `PrReviewCommandsEnv.intentFor(payload)`) and the harness fills that instead.
3. A criterion marked "not met" also yields a finding of kind `criteria` with a path (line or null), not only a line in
   the "Does it do what was asked?" section. If not, the scorer for `unmet-criterion` must read the criteria section
   (status not-met + evidence path) instead.
4. The run result still carries every parsed finding (up to 50) with its kind; the per-kind cap applies when posting,
   not in `runPrReview`. If the run caps, the benchmark scores the capped list and the report says so.
5. `renderReviewerInstructions()` and `renderReviewerPrompt(input)` stay the two render entry points, the prompt input
   keeps `diffPath`, `title`, `changedFiles`, and severity stays `high | medium | low` on every kind. If GWP-392
   restructures rendering, the seam wraps the new entry points; if severity changes per kind, the false-alarm rule
   needs a per-kind threshold.
6. GWP-392 lands on `development` as identifiable commits, so P0 (the commit before them) can be named. The baseline is
   recorded by commit and hash either way.
