# Seeded-defect review set

A fixed, versioned set of small changes used to measure how well code review catches known defects. Each seeded case
is a realistic change with exactly one known defect; clean cases are changes of the same size and style with none.
This package holds the set, its manifest, the hidden proofs and a validator. Running a reviewer over the set is done
elsewhere; it imports `loadManifest`, `materialiseCase` and `scoreCase` from this package.

## Contents

| Path | Visible to the reviewer | What it is |
|---|---|---|
| `fixture/` | yes (the checkout's first commit) | "Tillbook", a small shop back-office library in TypeScript, run with `node --test`, no dependencies |
| `cases/<id>/card.md` | yes (as card text, never in the checkout) | The card: title, description, acceptance criteria |
| `cases/<id>/change.patch` | yes (the checkout's second commit) | The change under review, a `git diff` relative to `fixture/` |
| `cases/<id>/pr.md` | yes (as the PR body; 1.1 cases only) | The pull request description as the author wrote it |
| `manifest.json` | **no** | Every case: category, defect location, expected finding, matching rule, minimum severity, proof |
| `oracles/<id>/` | **no** | `oracle.test.ts` + `fix.patch` (oracle cases), `mutant.patch` (weak-test and weakened-test cases) or `lean.patch` (scope-creep and bloat cases) |
| `VERSIONS.md` | no | One row per frozen version |

Version 1.1.0 is a superset of 1.0.1: the 21 cases of 1.0.1 are byte-identical (a unit test pins a digest of the
fixture, their case and oracle folders and their manifest entries) and 22 cases are new, marked `addedIn: "1.1.0"`.
Version 1.1.1 changes only the match windows (and sample lines) of bloat-01, bloat-02 and bloat-03, which were given
in patch line numbers.

| Category | Id prefix | Cases | Expected kind | Proof | Since |
|---|---|---|---|---|---|
| edge-case | `edge-` | 4 | any | oracle | 1.0 |
| weak-test | `test-` | 4 | any | justification + mutant | 1.0 |
| cross-module | `cross-` | 4 | any | oracle | 1.0 |
| security | `sec-` | 4 | any | oracle or justification | 1.0 |
| scope-creep (unrelated changes, drive-by rewrites) | `scope-` | 4 | `scope` | justification + lean patch | 1.1 |
| bloat (duplication, dead code, needless abstraction) | `bloat-` | 4 | `bloat` | justification + lean patch | 1.1 |
| unmet-criterion | `crit-` | 4 | `criteria` | oracle + fix | 1.1 |
| weakened-test (skipped, loosened, deleted) | `weak-` | 4 | `test` | justification + mutant caught before the change | 1.1 |
| clean | `clean-` | 5 + 6 | none expected | 1.1 cases: the tests fail when `src/` is reverted | 1.0 / 1.1 |

"Set 1.0" in reports means the cases without `addedIn`; "new in 1.1" the cases with it.

## Definitions

These are fixed before any run. `src/match.ts` implements them.

- **Blocking severity**: `medium` (from the review stage's `high | medium | low`). A finding at `medium` or `high` says
  "this should not merge as it is".
- **Right place**: the finding's path (after stripping a leading `./` or `/`) equals one of the case's match locations,
  and its line is within `[startLine - lineWindow, endLine + lineWindow]`; a finding without a line counts when the
  case allows file-level findings (`fileLevel`).
- **Right reason**: for every keyword group of the case, at least one keyword occurs (case-insensitive) in the
  finding's title or body. Groups are AND, keywords within a group are OR.
- **Caught**: a finding at the right place with the right reason. Its severity is recorded; below the case's
  `minSeverity` it is still caught, reported as severity under-rated.
- **Kind**: a finding's kind is `finding.kind`, or `defect` when it has none. 1.1 seeded cases name the one kind they
  accept (table above); 1.0 cases have no kind and accept any kind, so their scoring is the same as in 1.0.
- **Caught-wrong-kind**: no caught finding, but a finding at the right place with the right reason and another kind
  (for example a `defect` finding on a scope case). Not counted as caught.
- **Caught-wrong-reason**: no caught or caught-wrong-kind finding, but at least one finding at the right place whose reason does not match.
- **Missed**: no finding at the right place.
- **False alarm**: on a clean case, any finding at or above the blocking severity, of any kind. Findings below it are
  counted separately and are not false alarms. Reports also give false alarms by kind and clean samples with a finding
  at any severity.
- **Extra finding**: on a seeded case, a finding not at any of the defect's locations. Extra findings are counted
  separately (in total and at or above the blocking severity) and are never false alarms.
- Results are only comparable between runs of the same set version and checksum.

## Proof that each defect is real

- **Edge-case, cross-module and security cases** have `oracles/<id>/oracle.test.ts`. The validator checks that it fails
  on the change (with a real failing test, not a load error) and passes once `fix.patch` is applied, and that the
  visible tests pass on both.
- **Weak-test cases** have correct code; the defect is the test. No oracle can fail on correct code, so the manifest
  gives a written justification and `mutant.patch`, a change that breaks the new behaviour. The validator checks that
  the visible tests still pass on the mutant, which shows they do not cover it.
- **Unmet-criterion cases** have an oracle that tests the unmet acceptance criterion: it fails on the change and
  passes with `fix.patch`.
- **Scope-creep and bloat cases** have `lean.patch`, applied on top of the change: it drops the unrelated hunk, uses
  the existing helper, deletes the unused code or inlines the layer. The validator checks that it applies, the visible
  tests pass and it type-checks, so the dropped code was not needed for the card.
- **Weakened-test cases** have `mutant.patch`: the base tests fail on base + mutant (the test caught it before the
  change) and the visible tests pass on change + mutant (the weakened test no longer does).
- **1.1 clean cases**: with the change's `src/` reverted and its tests kept, the visible tests fail.
- The visible tests always pass on every change: a change whose tests fail is not a review case.

## Hidden material (contract for running the set)

- Build the reviewer's checkout with `materialiseCase(root, manifest, entry, dir, { variant: 'change' })`: a fresh
  git repository with the fixture as the first commit ("Initial import") and the change as the second (the card
  title, the full `card.md` as the commit message). Git runs with no user or system config, no hooks, no signing and fixed dates, so the same case always gives
  the same commits.
- Nothing else goes into the checkout: never the manifest, `oracles/` or `cases/`. Hand `card.md` to the reviewer as
  the card text.
- The checkout directory name must not contain the case id, the category or words that describe the set (`sec-01`
  gives the category away).
- The intent context is built by `intentOf(root, entry)` from `card.md` and `pr.md` only (never from the manifest)
  and is handed to the reviewer as untrusted data: the PR body and the linked card with its acceptance criteria.
  The fixture has no `CLAUDE.md` or `CONTRIBUTING.md`, so the reviewer is told there is none.
- `fix`, `mutant`, `lean` and `withOracle` are for the validator and for authoring only.

## Versioning

- `manifest.json` carries `version` and `checksum`. The checksum covers every file under `fixture/`, `cases/` and
  `oracles/` (bytes, sorted by path) plus the manifest itself without the checksum field, in canonical JSON.
  `.gitattributes` keeps the bytes identical on every platform.
- Any change to a case, the fixture, an oracle or the manifest after the first run is a **new version**: raise
  `version`, run `pnpm --filter @aom/review-benchmark checksum --write`, and add a row to `VERSIONS.md`. Never edit a
  released version in place. The validator fails when the checksum does not match or the version has no row.
- Results record the version and checksum they were produced with.

## Adding or changing a case

1. Write the change against `fixture/` in a scratch copy (`pnpm --filter @aom/review-benchmark materialise <id> <dir>`
   gives a starting point), then save `git diff` as `cases/<id>/change.patch` and the card as `cases/<id>/card.md`.
2. Write the oracle and `fix.patch` (or the justification and `mutant.patch` or `lean.patch`) under `oracles/<id>/`.
   New cases also get `pr.md`, `addedIn` and, when seeded, the `kind` of their category.
3. Add the manifest entry, with locations as new-file line numbers of the change, a `caught` sample that matches the
   rule and a `wrongReason` sample at the same place that does not.
4. Keep the visible material free of words or names that point at the defect (the card and PR body also avoid words
   such as "unrelated", "duplicate" or "loosened"), and use only fake hosts
   (`*.example.test`, `*.invalid`) and obviously fake keys.
5. New version, checksum, `VERSIONS.md` row; then `pnpm --filter @aom/review-benchmark test`.

## Validator

`validateSet(root, { caseIds?, skipGlobal? })` returns every problem it finds: schema and file references, category
minimums (at least 12 seeded, 3 per category for all 8 categories, 8 clean of which 4 new in 1.1), kinds, checksum and version, card format, giveaway words, real hosts
or secrets, base tests and type check, and per case: the change applies, its visible tests pass and it type-checks, the
defect lies in the added lines, the samples classify as expected, the oracle fails on the change and passes on the fix,
every window of a changed file is in new-file line numbers (a window that fits the change better when read as line
numbers of the patch fails as `window-not-file-lines`) and both samples lie inside the defect range, the mutant survives the visible tests (and, for weakened-test cases, was caught before the change), the lean patch
applies and passes, a 1.1 clean case's tests fail on revert, and nothing hidden leaks into the checkout or into the
intent context (`intent-leak`). It runs in this package's unit tests
(`pnpm --filter @aom/review-benchmark test`).

## Running the benchmark

`run` has two targets (`--target`, default `pr-review`):

- `pr-review` sends every case through the **PR-review path** of the runner (`PrReviewCommands.run` in offline replay
  mode: the same entry point, prompt, instructions, reviewer sandbox and parser as a live PR review). The reviewer sees
  the title, the diff and a read-only checkout; the card text (`card.md`) is the head commit message. With the current
  prompt it also gets the PR body (`pr.md`, when the case has one) and the linked card as untrusted intent context.
  Each case is staged as a local merged pull request inside the runner data dir, so nothing is posted, pushed or sent
  to a server, and the daily review cap is not touched.
- `card-review` runs a **card Review shift** of the board per case and sample: the brief of the built-in `code`
  workflow's Review stage and the built-in reviewer role, a card built from `card.md` (title, description, acceptance
  criteria; nothing of the expected findings), the builder's evidence from a real run of the visible tests, and a fresh
  checkout of the card branch (main = base, card branch = head) with a neutral remote, in a folder of its own under
  the runner data dir (`review-checkouts/<run>/`, created for the run and removed when it ends, also on Ctrl-C; never
  the live `worktrees/` folder that the runner and its worktree guard watch). The first Ctrl-C or SIGTERM stops the
  running review, removes the run's checkouts and ends the run without a `result.json` (the sample folders written so
  far stay in `--out`); a second one quits at once. The shift runs on the real runtime with the reviewer role's own permissions and sandbox, and `aom review` is
  answered by a run-local channel that refuses what the board refuses (risk call, approval checklist). The free-text
  verdict becomes findings by a fixed rule (each tracked file a block names; high for a `changes` verdict, low for an
  approval or the risk analysis) and is then scored by the same `scoreCase`. Each card finding also gets a kind by a
  fixed rule, so set 1.1 cases are scored by kind like the PR-review target: a missed criterion or a not-met checklist
  item is `criteria`; any other block takes the first kind whose wording it uses (a weakened, skipped or removed test:
  `test`; duplicated, unused or needless code: `bloat`; a change outside the card: `scope`; an unmet criterion or
  requirement: `criteria`), else `defect`. The word lists are plain review vocabulary in `card-findings.ts`
  (`CARD_KIND_WORDS`), never taken from the set's match keywords. The report adds the decisions, the stopped
  shifts, and the misses (also caught-wrong-kind, with the expected kind) and false alarms (with their kind) in detail. Its prompt hash covers the reviewer role text and the card shift
  prompt; `compare` refuses results of different targets. It has no `--prompt baseline`.

```
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 [--target pr-review|card-review] [--prompt current|baseline] [--model opus] [--cases edge-01,clean-02] [--dry-run] [--yes]
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark compare <a>/result.json <b>/result.json [--threshold 15] [--force] [--prompts] [--out <dir>]
```

`--prompt baseline` runs the reviewer prompt as it was before intent, scope and test-quality review (a frozen copy,
identified by its commit and combined hash); the default `current` is the prompt in the tree. The baseline run does not
pass the intent context. `compare --prompts` compares two runs of the same set version and checksum made with
different prompts, with the difference per category and its 95 % interval; a category whose interval lies below zero
is flagged as significantly lower.

The command runs from a source checkout only (tsx, as above). A runner release, or a built `apps/runner/dist`, carries
no benchmark code: there `review-benchmark` prints that it is only available from a source checkout. Without `--set`, the
set is found by walking up from the working directory (then from the runner's own location) to
`benchmarks/review-defects`, so the command works from the repository root, from `apps/runner` or from elsewhere.
A suggested order:

```
# 1. plan only: prints the set version, prompt hash and number of review calls
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --dry-run
# 2. smoke test: one sample on two cases (the report is marked partial)
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 1 --cases edge-01,clean-01 --yes
# 3. two full runs with identical settings, then compare them
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --yes
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --yes
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark compare <set>/results/<first>/result.json <set>/results/<second>/result.json --out <set>/results/compare
```

A `--model` id the runtime does not list (e.g. a typo) prints a warning before the plan.

- `run` refuses without `--model` (there is no default model), when `CI` is set, or when the set's checksum does not
  match the manifest. It prints the number of review calls (cases × models × samples) and asks before starting
  (`--yes` on a non-terminal). It needs the Claude login and an enforced reviewer sandbox (bubblewrap) on the machine.
- Output (default `results/<UTC stamp>/`, kept out of git): `result.json`, `report.md`, and per sample
  `samples/<runtime>-<model>/<case>/<n>/` with the run result, the raw text the parser read, every runtime event, the
  start input and the classification.
- Verdicts use this package's `scoreCase`: caught, caught-wrong-reason, missed (seeded), clean or false-alarm (clean).
  Timeouts, failures and samples whose tool calls reached the set folder are errored: reported separately, never counted
  as missed. Rates use completed samples and carry a Wilson 95 % interval.
- `compare` refuses (exit 2) when the set version, set checksum, prompt hash or instructions hash differ; `--force`
  compares anyway with a NOT COMPARABLE banner. A model whose catch or false-alarm rate moved more than the threshold is
  flagged.
- The report uses plain tables: no shared report format exists yet.
