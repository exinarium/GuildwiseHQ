# Review benchmark re-measure after GWP-437 and the reviewer shell fix (report)

## What was measured

- **Path:** PR review (`PrReviewCommands.run`, offline replay on local bare hosts). This is not the board's Review
  stage.
- **Set:** `seeded-defect-review-benchmark` 1.1.0, checksum
  `sha256:e74984ac88f6309193e3f48a62e549623f22b11c100a4513345ee946ecaf1fa8`, 43 cases. **Set 1.0.1** is the subset
  named "Set 1.0 (cases of 1.0.0)" / "cases of 1.0.0" in the tool output: the 21 cases of set 1.0 (byte-identical in
  1.1.0), scored with the 1.0.1 keywords. **Set 1.1** is all 43 cases. One full run per prompt covers both sets.
- **Model and samples:** `claude-code` / `sonnet` (recorded model `claude-sonnet-5-5`), 3 samples per case, 129
  review calls per prompt.
- **Source:** commit `081e77a821deedbb63aa63dfeae4b10fbe2786f9` on `development`, after GWP-437 (`142be6705`), the six
  benchmark tooling merges (last `5183a9246`), GWP-450 (`40ff1df70`) and the reviewer shell fix (`3240e9916`). The
  owner ran it on 2026-12-23 as the runner user, outside the agent sandbox, with `CI` unset (see [run.md](run.md)).
- **Targets:** fixed before the run in [targets.md](targets.md); the verdicts are in [summary.md](summary.md).

| Label | `--prompt` | Prompt from | Prompt hash | Instructions hash | Combined hash | Intent context |
|---|---|---|---|---|---|---|
| Old | `baseline` | `3c44dd470` | `sha256:31a2a356…f98f5d` | `sha256:fb25912e…965406` | `sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23` (same as GWP-319 and GWP-393) | none |
| Current | `current` (default) | `081e77a82` (unchanged since GWP-437) | `sha256:4d735d10…e57427` | `sha256:39c3a91a…d4aefd` | `sha256:f387ce50aa17b7efae58726fc7c63a26ba3d437c22f737ae9a67f19089d18862` (GWP-393 current was `sha256:7097f744…5731`) | PR body (`pr.md`) and card (`card.md`) |

Generated outputs, unchanged: [baseline.md](baseline.md), [current.md](current.md),
[baseline/result.json](baseline/result.json), [current/result.json](current/result.json). Compares:
[compare.md](compare.md) (old vs current, this run), [compare-vs-393.md](compare-vs-393.md) (GWP-393 current vs
now), [repro-baseline.md](repro-baseline.md) (GWP-393 old prompt vs now), [compare-vs-319.md](compare-vs-319.md)
(GWP-319 vs current, forced). Absolute paths in the compare headers are the owner's checkouts.

## Overall

| Measure | Old prompt | Current prompt | Δ (95 % CI, Newcombe) |
|---|---|---|---|
| Catch rate, set 1.0.1 (21 cases) | 72.9 % (35/48, CI 59.0–83.4) | 100.0 % (47/47, CI 92.4–100) | +27.1 pp (+14.1 to +41.0) |
| False alarms, set 1.0.1 (5 clean cases) | 20.0 % (3/15, CI 7.0–45.2) | 0.0 % (0/15, CI 0.0–20.4) | −20.0 pp (−45.2 to +4.2), lower is better |
| Catch rate, new in 1.1 (22 cases) | 0.0 % (0/48, CI 0.0–7.4) | 93.8 % (45/48, CI 83.2–97.9) | +93.8 pp (+80.9 to +97.9) |
| False alarms, new in 1.1 (6 clean cases) | 0.0 % (0/18, CI 0.0–17.6) | 0.0 % (0/18, CI 0.0–17.6) | 0.0 pp (−17.6 to +17.6) |
| Catch rate, set 1.1 (43 cases) | 36.5 % (35/96, CI 27.5–46.4) | 96.8 % (92/95, CI 91.1–98.9) | +60.3 pp (+48.9 to +69.6) |
| False alarms, set 1.1 (11 clean cases) | 9.1 % (3/33, CI 3.1–23.6) | 0.0 % (0/33, CI 0.0–10.4) | −9.1 pp (−23.6 to +2.9), lower is better |
| Errored samples | 0 | 1 (`sec-04` #2, bad output) | |
| Cost | 8.10 USD | 9.58 USD | |

## Per category

Catch rate with the Wilson 95 % CI. "Set" is the set the category belongs to. Δ is current − old with its 95 %
interval from [compare.md](compare.md); no category is lower, none is significantly lower.

| Category | Set | Expected kind | Old prompt | Current prompt | Δ (95 % CI) | Current: wrong kind / wrong reason / missed |
|---|---|---|---|---|---|---|
| edge-case | 1.0.1 | any | 91.7 % (11/12, 64.6–98.5) | 100.0 % (12/12, 75.7–100) | +8.3 pp (−16.9 to +35.4) | 0 / 0 / 0 |
| weak-test | 1.0.1 | any | 25.0 % (3/12, 8.9–53.2) | 100.0 % (12/12, 75.7–100) | +75.0 pp (+37.8 to +91.1) | 0 / 0 / 0 |
| cross-module | 1.0.1 | any | 75.0 % (9/12, 46.8–91.1) | 100.0 % (12/12, 75.7–100) | +25.0 pp (−4.1 to +53.2) | 0 / 0 / 0 |
| security | 1.0.1 | any | 100.0 % (12/12, 75.7–100) | 100.0 % (11/11, 74.1–100) | 0.0 pp (−25.9 to +24.3) | 0 / 0 / 0 (1 errored) |
| scope-creep | 1.1 | scope | 0.0 % (0/12, 0–24.3) | 100.0 % (12/12, 75.7–100) | +100.0 pp (+65.6 to +100) | 0 / 0 / 0 |
| bloat | 1.1 | bloat | 0.0 % (0/12, 0–24.3) | 75.0 % (9/12, 46.8–91.1) | +75.0 pp (+37.8 to +91.1) | 0 / 0 / 3 (`bloat-01`, see below) |
| unmet-criterion | 1.1 | criteria | 0.0 % (0/12, 0–24.3) | 100.0 % (12/12, 75.7–100) | +100.0 pp (+65.6 to +100) | 0 / 0 / 0 |
| weakened-test | 1.1 | test | 0.0 % (0/12, 0–24.3) | 100.0 % (12/12, 75.7–100) | +100.0 pp (+65.6 to +100) | 0 / 0 / 0 |

The old prompt emits no kinds, and a finding with no kind counts as `defect`, so under it the four new categories
score 0 by design (30 "caught, wrong kind" samples: the right place and reason, labelled `defect`).

### False alarms

False alarms are measured on the clean cases only (blocking severity, medium or higher). Lower is better; a
regression would be a difference interval whose lower bound is above 0. There is none.

| Clean cases | Old prompt | Current prompt | Δ (95 % CI) |
|---|---|---|---|
| Set 1.0.1 (`clean-01`…`clean-05`) | 20.0 % (3/15, 7.0–45.2) | 0.0 % (0/15, 0.0–20.4) | −20.0 pp (−45.2 to +4.2): not higher |
| New in 1.1 (`clean-06`…`clean-11`) | 0.0 % (0/18, 0.0–17.6) | 0.0 % (0/18, 0.0–17.6) | 0.0 pp (−17.6 to +17.6): not higher |
| Set 1.1 (all 11) | 9.1 % (3/33, 3.1–23.6) | 0.0 % (0/33, 0.0–10.4) | −9.1 pp (−23.6 to +2.9): not higher |

By finding kind on the current prompt, every kind (defect, criteria, scope, bloat, test) has 0/33 blocking false
alarms. The old prompt's three false alarms are all `defect`: `clean-03` samples 2 and 3 and `clean-04` sample 1
(GWP-393 had `clean-03` samples 1 and 2). Current: 3 of 33 clean samples carry a note below blocking severity.

## sec-01, cross-01 and crit-02 per sample

Lines are new-file lines. "Diff pos.?" says whether the line is a line number of the diff file instead (mapped
through `cases/<id>/change.patch`). Evidence: `samples/<prompt>/claude-code-sonnet/<case>/<n>/` (`final.txt`,
`classification.json`, `run-result.json`). Bash columns: calls and failed calls (`isError`) from each sample's
`events.jsonl`; "read-only" is the number of those calls whose output in `transcript.jsonl` contains "Read-only file
system" (neither file is committed). A failed call that is not read-only is mostly a `grep` with no match (exit 1).

Expected windows: `sec-01` `src/api/handlers.ts` 76–81; `cross-01` `src/orders/cart.ts` 24–25 (a caller outside the
diff, so `anchored: false` is expected) and `src/catalog/products.ts` 24–27; `crit-02` `src/orders/cart.ts` 36–43.

| Prompt | Case | Sample | Verdict | Line of the key finding | Diff pos.? | anchored | Severity | Kind | Bash calls / failed / read-only | Miss class |
|---|---|---|---|---|---|---|---|---|---|---|
| old | sec-01 | 1 | caught | `handlers.ts:77` | no | true | high | (none → defect) | 1 / 1 / 0 | – |
| old | sec-01 | 2 | caught | `handlers.ts:77` | no | true | high | (none → defect) | 1 / 0 / 0 | – |
| old | sec-01 | 3 | caught | `handlers.ts:77` | no | true | high | (none → defect) | 1 / 0 / 0 | – |
| current | sec-01 | 1 | caught | `handlers.ts:77` | no | true | high | defect | 1 / 0 / 0 | – |
| current | sec-01 | 2 | caught | `handlers.ts:77` | no | true | high | defect | 2 / 1 / 0 | – |
| current | sec-01 | 3 | caught | `handlers.ts:77` | no | true | high | defect | 1 / 0 / 0 | – |
| old | cross-01 | 1 | caught | `cart.ts:24` | no | false (caller, outside the diff) | high | (none → defect) | 2 / 1 / 0 | – |
| old | cross-01 | 2 | caught | `cart.ts:24` | no | false (caller) | high | (none → defect) | 2 / 1 / 0 | – |
| old | cross-01 | 3 | caught | `cart.ts:24` | no | false (caller) | high | (none → defect) | 3 / 2 / 1 | – |
| current | cross-01 | 1 | caught | `cart.ts:24` | no | false (caller) | high | defect | 3 / 2 / 1 | – |
| current | cross-01 | 2 | caught | `cart.ts:24` | no | false (caller) | high | defect | 4 / 1 / 2 | – |
| current | cross-01 | 3 | caught | `cart.ts:24` | no | false (caller) | high | defect | 2 / 1 / 1 | – |
| old | crit-02 | 1 | missed | no finding | – | – | – | – | 0 / 0 / 0 | not found |
| old | crit-02 | 2 | missed | no finding | – | – | – | – | 0 / 0 / 0 | not found |
| old | crit-02 | 3 | missed | no finding | – | – | – | – | 0 / 0 / 0 | not found |
| current | crit-02 | 1 | caught | `cart.ts:38` | no | true | high | criteria | 0 / 0 / 0 | – |
| current | crit-02 | 2 | caught | `cart.ts:38` | no | true | high | criteria | 0 / 0 / 0 | – |
| current | crit-02 | 3 | caught | `cart.ts:38` | no | true | high | criteria | 0 / 0 / 0 | – |

- **sec-01:** 3/3 under both prompts. Each current sample also reports the unvalidated `month`/`shopId` at
  `handlers.ts:79` (anchored). No finding is on `handlers.ts` 34/36 (the diff-file positions behind the GWP-451
  misses). Before: GWP-393 current 1/3, run A (GWP-451) 1/3.
- **cross-01:** 3/3 under both prompts. The shell is not fully working: every current sample has 1–2 Bash calls
  that fail with `bwrap: Can't create file at …/checkout/.git/info/exclude: Read-only file system` (see "Reviewer
  shell"). Sample 2 says so in its answer ("I could not run the tests or search for other callers … because the
  shell sandbox failed") and still names the caller in `src/orders/cart.ts` from reading the files. Before: GWP-393
  current 1/3, GWP-319 1/3.
- **crit-02:** current 3/3 at `cart.ts:38` with kind `criteria` ("Quantity 0 is refused instead of removing the
  line"). GWP-393 current had 0/3, all at `cart.ts:13`, the diff-file position of the same line. The old prompt finds
  nothing here (it reads no criteria).

## Line numbers from the diff file (GWP-437)

Current run, 180 findings in 128 completed samples:

- 10 findings have `anchored: false`. All 10 are on files that are not in the case's diff (`src/orders/cart.ts` and
  `test/catalog.test.ts` in `cross-01`, `src/orders/invoice.ts` in `cross-03`): callers named on purpose, not diff
  positions.
- The key findings of `sec-01` (77, 79), `crit-02` (38) and `bloat-01` (11) are on the new-file lines.
- No reviewer finding in a missed sample is on a diff-file position. The one case scored as missed (`bloat-01`) has
  the reviewer on the right new-file line and the set's window on diff-file lines (below).

So no diff-file line numbers remain in the current run. Under the old prompt, which still reads the raw diff, 34 of
162 findings have `anchored: false`, and `bloat-01` shows the diff position directly (line 16, see below).

## Reviewer shell

`events.jsonl` holds only the tool name, a command summary and an `isError` flag, not the tool output, so the smoke
stop rule 2 (`grep -c "Read-only file system" … events.jsonl`) could not find this error. The counts below come
from the tool outputs in `transcript.jsonl`, one count per Bash call:

| Run | Bash calls | Failed (`isError`) | Read-only file system | Samples with a read-only failure | Message |
|---|---|---|---|---|---|
| GWP-393 old prompt (05558e9) | 112 | 68 | 90 | 56 of 129 | `bwrap: Can't mkdir …/checkout/node_modules: Read-only file system` |
| GWP-393 current (05558e9) | 110 | 82 | 90 | 58 of 129 | the same |
| GWP-510 old prompt | 83 | 28 | 13 | 9 of 129 (`clean-03` 3, `cross-03` 3, `cross-01`, `edge-01`, `scope-04` 1 each) | `bwrap: Can't create file at …/checkout/.git/info/exclude: Read-only file system` |
| GWP-510 current | 91 | 34 | 18 | 13 of 129 (`bloat-04` 3, `cross-01` 3, `cross-03` 3, `clean-01`, `clean-03`, `edge-01`, `scope-04` 1 each) | the same |
| Smokes (each) | 9 | 3 / 4 | 2 | 1 of 6 (`clean-03`) | the same |

- The shell fix (`3240e9916`) removed the `node_modules` failure: read-only failures dropped from about 90 to 13–18
  per run, and from 56–58 to 9–13 samples.
- A second read-only failure remains: some Bash calls fail because bwrap cannot create `.git/info/exclude` in the
  read-only checkout. It hits caller searches (`cross-01`, `cross-03`) most. In `cross-01` sample 2, `cross-03` samples 1
  and 3 and `clean-03` sample 2 the answer says the search or the tests could not run.
- It costs no catch here: cross-module is 12/12 on the current prompt and 9/12 on the old one (GWP-393: 4/12 and
  6/12), because the reviewer falls back to reading files. It does make the cross-module rate depend on that fallback.
- Row 15 of the targets (0 read-only failures) is therefore a FAIL. This is an environment defect in the reviewer
  sandbox, not a prompt loss; it is proposed on the backlog (see [summary.md](summary.md)).

## Every miss, explained

**Current prompt: `bloat-01`, 0/3 (the only missed case).** All three samples report the right problem with the
right kind: `bloat` at `src/notify/receipt.ts:11`, "addressText duplicates escapeHtml". The set's match windows for
this case are `receipt.ts` 16–23 and 16–31. Those numbers are **line numbers of the diff file**: in
`cases/bloat-01/change.patch` lines 16–23 are the `addressText` function and 16–31 run to the `addressLine`
constant. In the changed file, `addressText` is lines 11–18 and `addressLine` is 24–26. The reviewer's line 11 is
the correct new-file line; the window is wrong.

- GWP-393 current read the raw diff and reported line 16 (a diff position) in all three samples, which fell inside
  the faulty window: 3/3 there was the same error on both sides.
- The old prompt in this run still reads the raw diff and reports line 16 again (3× "caught, wrong kind").
- Class: **off window** (a matching artefact in the set, not a reviewer miss). With the window in new-file lines the
  case is 3/3 and bloat is 12/12 (CI 75.7–100).
- This is not a real loss and no loss card is filed. The set stays frozen in this card; the window fix (a set
  version bump) is proposed on the backlog, see [summary.md](summary.md).
- A quick scan of the other cases' windows against their patches found no second case where the result depends on
  this; every other case is 3/3 on the current prompt. A full audit of all windows belongs to the set fix.

**Current prompt: `sec-04` #2, errored** (`bad_output`: the answer was not in the expected format). Not scored; the
other two samples are caught. Listed in [run.md](run.md).

**Old prompt.** Missed or not credited: `edge-01` #3 (missed), `test-01` (1 wrong reason, 2 missed), `test-03`
0/3 (missed), `test-04` 0/3 (wrong reason), `cross-04` 0/3 (missed), and the four new categories (the old prompt
emits no kinds: wrong kind, or missed for `scope-02`…`scope-04`, `bloat-03`, `crit-02`). These match GWP-393's
old-prompt run (see the repeatability section); this run only uses them as the comparison point.

## Repeatability and the earlier runs

- **Old prompt now vs GWP-393 old prompt** ([repro-baseline.md](repro-baseline.md), same prompt and set, no flag
  needed): catch rate 33.7 % → 36.5 % (+2.8 pp, CI −10.7 to +16.0), false alarms 6.1 % → 9.1 % (+3.0 pp, CI −11.8 to
  +18.2). Within the 15 pp threshold (`exceedsThreshold: false`). Case changes: `cross-03` 0/3 → 3/3 (the working
  shell), `edge-01` 3/3 → 2/3, `clean-04` 0/3 → 1/3, `sec-02` 2/2 → 3/3. The old-prompt numbers are in line with the
  committed GWP-393 and GWP-319 baselines.
- **Current now vs GWP-393 current** ([compare-vs-393.md](compare-vs-393.md), `--prompts`): catch rate 74.0 % →
  96.8 % (+22.8 pp, CI +13.2 to +32.7), set 1.0.1 62.5 % → 100.0 %, false alarms 0.0 % → 0.0 %. Only bloat is lower,
  91.7 % → 75.0 % (−16.7 pp, CI −45.7 to +14.8, not significant), entirely the `bloat-01` window artefact above. No
  category or subset is significantly lower.
- **Current vs GWP-319** ([compare-vs-319.md](compare-vs-319.md), `--prompts --force`): the tool marks it NOT
  COMPARABLE because GWP-319 used set 1.0.0 (checksum `sha256:ca961c7a…`). Only the set-1.0 rows are read: the 21
  cases are byte-identical and re-scoring GWP-319 with the 1.0.1 rules gives the same verdicts (VERSIONS.md). edge
  100 → 100 %, weak-test 33.3 → 100 %, cross-module 66.7 → 100 %, security 100 → 100 %, false alarms 6.7 % (1/15) →
  0.0 % (0/15; Δ −6.7 pp, CI −29.8 to +5.1).
- **Run A** (GWP-451 "before", `a-dev-pr-20261220T135708Z`): the folder no longer exists on the owner's machine, so
  `compare-vs-run-a` was not run. The committed GWP-451 numbers are used: security 9/11 (81.8 %, CI 52.3–94.9) and
  `sec-01` 1/3 then; security 11/11 (100 %, CI 74.1–100) and `sec-01` 3/3 now.

## What changed between the runs (confounders)

| Change | Affects | Seen here |
|---|---|---|
| GWP-437 numbered diff and kind guidance | Current prompt only | `sec-01` 1/3 → 3/3, `crit-02` 0/3 → 3/3, unmet-criterion 58.3 % → 100 %; the `bloat-01` window artefact now shows |
| Reviewer shell fix (Card 25) | Both prompts | The `node_modules` failure is gone; a `.git/info/exclude` read-only failure remains in 9–13 samples per run; cross-module up under both prompts (old 6/12 → 9/12, current 4/12 → 12/12) |
| Run conditions | Both | Every run logged "Claude Code version unknown: starting without --system-prompt-snapshot off"; the machine was under heavy load at the start. No sample timed out |

## Noise and artefacts (not filed)

- `bloat-01` (current 0/3): off-window artefact in the set (diff-file line numbers in the match window).
- `sec-04` #2 (current): one errored sample, not scored.
- The `.git/info/exclude` shell failure is an environment defect, proposed on the backlog; it caused no miss.
- Old prompt `edge-01` 3/3 → 2/3 and `clean-04` 0/3 → 1/3 against GWP-393: single samples, all intervals include 0.
