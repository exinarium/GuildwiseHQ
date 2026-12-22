# Reviewer line anchors and the criteria/defect kind: design

## Question

The PR reviewer reports some findings on line numbers counted inside the diff file it reads, not on lines of the new
file. In the set 1.1 run this cost `crit-02` 3 of 3 samples and also hit `sec-01`, `cross-04`, `test-01/03/04` and
`weak-03` (see `docs/benchmarks/review-intent/report.md`, "Line numbers from the diff file"). In 2 more samples
(`crit-01` #3, `crit-04` #1) an unmet criterion was reported with kind `defect`. How should the reviewer get the
right line numbers and the right kind? How do we make sure a wrong line never lands as an inline comment on a real PR?
And how should the re-run be compared fairly with the GWP-393 run?

## Findings

### How the line number goes wrong

- `runPrReview` (`apps/runner/src/review/run.ts:340-380`) writes `modelDiff` unchanged to `scratch/pr.diff`. This is
  raw `git diff --unified=3`, so the diff text holds no new-file line numbers. The only way to get them is to count
  from the `@@ … +c,d @@` header.
- The reviewer opens `pr.diff` with its file viewer, which puts the line's position in `pr.diff` in front of each
  line. In `crit-02`, line 13 of `pr.diff` is the `quantity <= 0` check, which is new-file line 38. The model took the
  13 it could see instead of working out 38.
- The instructions already say "`line` is a line number in the new version of that file"
  (`instructions.ts:35`). The baseline prompt says the same and makes the same mistake (report.md: both prompts). So
  a prompt rule on its own (option b) is already known not to be enough.
- `anchoredLines()` (`run.ts:100-128`) is already correct. It reads `+c` from the hunk header and counts `+` and ` `
  lines. It has one small latent flaw: an added line whose text starts with `++ ` shows as `+++ …` and is read as a new
  file header. Nothing in the benchmark hits this.

### Where a wrong line could reach a real PR

The planning note says `buildReviewRequest` ignores `anchored`. That is true, but the runner's poster never sees an
unanchored line, because the **server** removes it first:

- `apps/server/src/commands/pr-review-runs.ts:229-233` and `apps/server/src/review/advisory-post.ts:148-153` build
  the post payload. They send `line`/`side: 'RIGHT'` only when `f.anchored && f.line`. Otherwise they leave the line
  out and put "Line N, outside the changed lines." at the top of the body.
- `buildReviewRequest` then sends a finding without a line in the review body. If the host refuses a line with a 422,
  the whole review is posted again with every finding in the body (`review-poster.ts:216-226`).
- Tests cover this already: `apps/server/test/pr-review-runs.test.ts:168-180` (line 99, `anchored: false` → no
  line) and `apps/server/test/pr-review-advisory-post.test.ts:49-64`.

So a line that is **not** in the PR diff is already never posted inline. The real problem is a line that **is** a
valid anchor but is the wrong line. For example, a diff-file position 13 for a file whose hunk starts at line 1 points
at an unrelated changed or context line. No check after the fact can tell this apart from a correct answer. The only
fix is that the model gives the right number in the first place.

### The kind

`instructions.ts:25` says "A criterion that is not met is also a finding of kind `criteria`". The word "also" suggests
a second finding, and the text never says what to do when the unmet criterion is also plainly wrong code (refund
ignores the order status, negative prices accepted). In both of those samples the model picked `defect`. `kind` is
listed at `instructions.ts:36` with no guidance on when to use which.

## Options

| | What | For | Against |
|---|---|---|---|
| a | Annotate the diff the reviewer reads: the new-file line number in a column in front of every added and context line | The number is right next to the line, so the model does not count. This is the usual fix (PR-Agent, for example, gives the model hunks with new-file line numbers for this reason). It also fixes real PRs | `pr.diff` is no longer a valid patch (only the model reads it). It changes the input for any prompt that reads the diff |
| b | Prompt rule and an example only | Small | Both prompts already state the rule and the model still gets it wrong in about 20 samples |
| c | Re-anchor after the run: if line N is unanchored and position N of `pr.diff` is a `+`/` ` line of the same file, move the finding there | Would recover `crit-02` with no prompt change | A guess. A finding about an unchanged line (cross-module) whose number happens to match a diff position would be moved onto an unrelated changed line, which R1 forbids. It also changes the measured result by heuristic |
| d | Move to the "nearest" anchored line | Always gives an inline comment | `crit-02` line 13 → line 35 (hunk start): an unrelated line. Same objection as c |

**Choice: a + b, no re-anchoring (c/d).** An unanchored line keeps its number and `anchored: false`, and is posted
without a line anchor, as it is today. This is the "posted without a line anchor" branch of R1 and AC2.

### Keep the baseline exactly frozen (R3)

`modelDiff` is shared by every prompt, so a plain option-a change would also feed the numbered diff to the frozen
baseline prompt. R3 allows that if the report says so. But it would make the baseline re-run a different measurement
from GWP-393's baseline, and the baseline prompt's text would not describe what it is reading.

Better: **make the diff format part of the renderer set.** `ReviewerRenderers` gets an optional
`formatDiff?: (diff: string) => string`. `PRODUCTION_RENDERERS` sets it to the new numbering function.
`BASELINE_PROMPT.renderers` does not set it, so the baseline gets the raw diff as before. Then:

- `baseline-prompt.ts` is not edited (the field is optional) and its combined hash stays
  `sha256:14752e42…8b23`.
- The baseline re-run measures the same thing as in GWP-393. Its numbers also show how much the results vary from one
  run to the next.
- The R3 shared-diff exception does not apply. The report says so in one sentence.

## Design

### 1. One diff walker (`apps/runner/src/review/run.ts`, or a new `apps/runner/src/review/diff-lines.ts`)

```ts
export type DiffRow = {
  text: string;               // the original diff line
  type: 'header' | 'hunk' | 'add' | 'context' | 'del' | 'meta';
  path: string | null;        // new-file path; null for a deleted file
  newLine: number | null;     // set for 'add' and 'context' only
};
export function walkDiff(diff: string): DiffRow[];
```

- A `+++ ` line outside a hunk sets the path (`b/` stripped, `/dev/null` → null), as today. `diff --git` resets it.
- `@@ -a[,b] +c[,d] @@`: set `next = c`, `oldLeft = b ?? 1`, `newLeft = d ?? 1`.
- Inside a hunk, while `oldLeft > 0 || newLeft > 0`:
  - `+` → add (`newLeft--`)
  - ` ` → context (both `--`)
  - `-` → del (`oldLeft--`)
  - `\` → meta
  - anything else ends the hunk and is a header.

  Counting from the header fixes the `+++ ` content flaw.
- `anchoredLines(diff)` becomes a fold over `walkDiff` (add and context rows per path). Its existing tests in
  `pr-review-run.test.ts:189` and `pr-review-changed-lines.test.ts` must pass unchanged. The numbers shown to the
  model and the anchors then come from **one** parser, so a number the model copies is always an anchor.

### 2. The numbered diff

```ts
/** The diff as the reviewer reads it: each added or context line starts with its line number in the new file. */
export function numberDiffForReviewer(diff: string): string
```

Header and hunk lines are unchanged. Hunk rows get a fixed column: `String(newLine).padStart(6)` for add and context
rows, six spaces for del and meta rows, then ` | `, then the original line (with its `+`/`-`/` `). Example:

```
@@ -40,6 +52,9 @@ export function setQuantity(
    52 |  export function setQuantity(cart: Cart, sku: string, quantity: number) {
    53 |    const line = cart.lines.find((l) => l.sku === sku);
       | -  if (!line) return;
    54 | +  if (!line) throw new Error('unknown sku');
```

In `runPrReview`, `await writeFile(diffPath, (render.formatDiff ?? identity)(modelDiff))`. Move the `render` lookup
(`run.ts:425`) above the write. Anchors still come from the full `diffText`. In a follow-up round, `modelDiff` is
`since..HEAD`, whose right side is also HEAD, so the numbers shown are HEAD's lines, the same file anchors refer to.
Nothing else changes: `changedFiles`, numstat and the findings cap use the raw text.

### 3. Prompt text (current prompt only; `apps/runner/src/review/instructions.ts`)

`renderReviewerPrompt`: after "The full change is in `…`; read it first…", add:

> In that file every added or unchanged line of a hunk starts with its line number in the new version of the file,
> then `|`; removed lines have no number. Use that number for `line`. The line numbers your file viewer shows for the
> diff file itself are positions in the diff, never lines of the source file.

`renderReviewerInstructions`, replace the `line` bullet (line 35):

> - `path` is the file as it is in the checkout. `line` is the line number in the new version of that file: the
>   number in front of the line in the diff, or the line number when you open the file itself. It is never the
>   position of the line inside the diff file. Example: under `@@ -40,6 +52,9 @@`, the first line of the hunk is
>   line 52 of the file; an added check shown as `    56 | +  if (qty <= 0)` has `line` 56, even when it is the 13th
>   line of the diff file. `line` is null when the finding is about the whole file or the whole change.

Replace the `kind` bullet (line 36), and change "is also a finding of kind `criteria`" at line 25 to "is a finding of
kind `criteria` (report it once, not also as a `defect`)":

> - `kind`: `criteria` when an acceptance criterion (or, without criteria, the stated goal) is not met or not shown to
>   be met by the change. Use it even when the code that is there is also wrong. Example: C2 says quantity 0 removes
>   the line, but the change refuses 0 with an error → `criteria`. `defect` when the code is wrong whatever the
>   criteria say. Example: a loop skips the last item, or a request field any caller can send is not checked →
>   `defect`. `scope`, `bloat` and `test` as described above. One problem is one finding.

Keep the JSON example and every other rule unchanged. No new kind, no schema change, no change to the cap or the
second-opinion floor.

### 4. Fingerprint (`apps/runner/src/review/benchmark/fingerprint.ts`)

The current prompt's text changes, so its hash changes anyway (AC3). For honesty, also fold the diff format into the
combined hash, **only when `formatDiff` is set**:
`combinedHash = sha256(`${prompt}\0${instructions}\0${formatDiff(SAMPLE_DIFF)}`)` with a small fixed
`SAMPLE_DIFF` (one `@@ -40,6 +52,9 @@` hunk). With no `formatDiff`, use the old formula, so the baseline hash is
unchanged and the pin test in `review-benchmark-baseline-prompt.test.ts` still passes. `promptFingerprint()` with no
argument uses `PRODUCTION_RENDERERS` (it gets the formatter from there; do not build a second renderer list).

### Files to change

| File | Change |
|---|---|
| `apps/runner/src/review/run.ts` (or new `diff-lines.ts`) | `walkDiff`, `numberDiffForReviewer`, `anchoredLines` on top of the walker; `ReviewerRenderers.formatDiff?`; `PRODUCTION_RENDERERS.formatDiff`; write the formatted `modelDiff` |
| `apps/runner/src/review/instructions.ts` | diff-format sentence in the prompt; `line` rule with an example; `kind` guidance with an example of each; "report it once" |
| `apps/runner/src/review/benchmark/fingerprint.ts` | diff format in the combined hash when present |
| `apps/runner/src/review/benchmark/baseline-prompt.ts` | **no change** |
| `packages/shared/**`, `apps/server/**`, `review-poster.ts`, `post.ts`, `summary.ts` | no change (server already posts unanchored findings without a line) |
| `docs/benchmarks/review-intent/report.md`, `run.md` (+ `rerun-*.md`, `integrity.md`) | after the owner's run, see below |

Expected size: about 80 lines of product code, about 150 lines of tests, plus docs. This does not count as large.

## Tests (unit, no paid calls)

1. `walkDiff`/`numberDiffForReviewer` (new tests, or in `pr-review-changed-lines.test.ts`). Fixture: two files, the
   first with hunks `@@ -40,6 +52,9 @@` and `@@ -120,3 +135,4 @@`, the second a new file (`@@ -0,0 +1,3 @@`), a
   deleted file (`+++ /dev/null`), a `\ No newline` line, and an added line whose text is `++ x` (shows as `+++ x`).
   Check that every number in the numbered output is the row's new-file line, that removed rows have no number, that
   the header lines are unchanged, and that the set of numbers shown per path equals `anchoredLines(fixture)`.
2. AC1, `pr-review-run.test.ts`: `runPrReview` with `deps.diff` = that fixture and a fake reviewer answer with findings
   on new-file lines 53 and 136. Check: `scratch/pr.diff` holds `    53 | +` (numbered), and both findings come back
   with those lines and `anchored: true`.
3. AC2, same file: a finding at line 13 (its diff-file position, not a new-file anchor) comes back with `line: 13`,
   `anchored: false` (not moved). The server side is covered already (`pr-review-runs.test.ts:168-180`,
   `pr-review-advisory-post.test.ts:49-64`). Add one `buildReviewRequest` case in `pr-review-post.test.ts`: a payload
   finding without a line gives no inline comment and appears in the body, and one with a line gives
   `{ line, side: 'RIGHT' }`.
4. Baseline untouched: `runPrReview` with `renderers: BASELINE_PROMPT.renderers` writes `pr.diff` byte-equal to the
   raw diff. `promptFingerprint(BASELINE_PROMPT.renderers).combinedHash` is unchanged (existing test), and the current
   hash differs from the GWP-393 current hash `sha256:7097f744…5731`.
5. Prompt contains-checks (`pr-review-intent.test.ts`): the prompt has the "line number in the new version … `|`"
   sentence. The instructions have the `@@ -40,6 +52,9 @@` example, "never the position", and the `criteria`/`defect`
   guidance with both examples.
6. Existing tests that pin `pr.diff` to the raw text must now expect the numbered form, because production renderers
   are used there: `pr-review-advisory.test.ts:509` (`NEW_ONLY`) and `:524` (`FULL`). Compare with
   `numberDiffForReviewer(NEW_ONLY)` etc. The assertion stays as strict as before.
7. `pnpm --filter @aom/runner test`, `pnpm --filter @aom/shared test`, typecheck and lint. Then the two dry runs from
   `run.md` (both exit 0, 129 calls each; baseline hash `sha256:14752e42…8b23`, current hash new).

## The paid run (owner, as in GWP-393)

The builder commits, then asks the owner (`aom question`) to run from the card worktree at that commit, as the runner
user, `CI` unset, enforced bubblewrap. Use `OUT=benchmarks/review-defects/results/review-anchor-<UTC stamp>`
(git-ignored).

1. Dry runs (both prompts).
2. Smoke, 1 sample, both prompts, `--cases crit-01,crit-02,sec-01,scope-01,weak-01,clean-06`. These are the card's
   five cases plus `sec-01`, the other line-number victim. Stop if `crit-02` on current still reports a diff position.
3. Full runs, 3 samples, `--prompt baseline` and current, then
   `compare $OUT/baseline/result.json $OUT/current/result.json --prompts`.
4. For AC6, also
   `compare <GWP-393 OUT>/current/result.json $OUT/current/result.json --prompts --out $OUT/compare-vs-393` (the
   GWP-393 folder is `benchmarks/review-defects/results/review-intent-20261220T125851Z` in the owner's checkout). This
   is the before/after view of this card's change.

## Report update (after the owner posts the results)

Add a section "Re-run after the line-number and kind fix" at the top of
`docs/benchmarks/review-intent/report.md`. Keep the GWP-393 results below it as history. The new section has:

- commit, `OUT` path, date, cost
- the prompt table with fingerprints: baseline unchanged, current new
- one sentence that the baseline read the raw diff (the diff format belongs to the current prompt only, so the R3
  exception does not apply)
- the per-category table and the false alarms
- the acceptance re-score: GWP-393 AC5 PASS/FAIL with n/12 and CI; `crit-02` anchor misses (must be 0); unmet-criterion
  misses with kind `defect` (must be 0)
- overall catch rate and false alarms against GWP-393 current (74.0 %, 0.0 %) with the compare's CI, and every
  category that drops, named and explained from the samples
- the "line numbers from the diff file" analysis redone for the current run (expected empty)

Put the generated outputs in `rerun-baseline.md`, `rerun-current.md`, `rerun-compare.md`, `rerun-compare-vs-393.md`,
and add the integrity record to `integrity.md`. Add the re-run commands and the run record to `run.md`.

If unmet-criterion stays under 70 %, the report says FAIL with the numbers. The cases and the scoring are not changed.
Needing 9 of 12 is close to the noise: if all 5 GWP-393 misses are fixed, the expected result is 11–12 of 12.

## Acceptance criteria → design

| AC | Covered by |
|---|---|
| 1. New-file line on a hunk not at line 1, unit test with fixture | §1–3; tests 1–2 |
| 2. Invalid line never posted inline | No re-anchoring; `anchored: false` → server posts without a line (existing code and tests); tests 3 |
| 3. Kind guidance with examples; current fingerprint changes, baseline unchanged | §3, §4; tests 4–5; baseline diff unnumbered, so no R3 exception |
| 4. Re-run both prompts, ≥ 70 % unmet-criterion | Owner run steps 1–3 |
| 5. No `crit-02` anchor misses; no `defect`-kind misses | §2–3; report section |
| 6. No regression beyond CI vs GWP-393 current | Owner run step 4; report names any drop |
| 7. report.md updated | Report update section |

## Risks

- **The model still uses the viewer's position.** The sentence in the prompt and the example address this directly. If
  the smoke run shows it, stop before the full runs and strengthen the wording. Do not add re-anchoring.
- **Token cost.** The diff file gets about 9 characters more per line. This is small next to the checkout reads.
- **"Report it once, as `criteria`"** could re-label some real defects that a criterion happens to cover as
  `criteria`. That is acceptable: the kind is a label and severity is unchanged. Set 1.0 accepts any kind, and false
  alarms count every kind.
- **Order in the group.** GWP-451 also edits `instructions.ts`. Whichever lands second merges the text, so it should
  re-run the prompt contains-checks.
- GWP-393 is merged into `development` (`c17bd32d2`), so the dependency recorded in planning is met. The builder
  starts from this branch.
