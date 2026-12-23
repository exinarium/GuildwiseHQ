# Review benchmark re-measure: one combined run of the current and the old reviewer prompt (design)

## Question

The tooling series and the reviewer fixes have now merged. Can one measurement on `development` close the open
benchmark follow-ups of GWP-315, GWP-392, GWP-393, GWP-437 and GWP-451? The measurement is the current PR-reviewer
prompt and the old (baseline) prompt, both on sets 1.0.1 and 1.1, with 3 samples. This report covers:

- what exactly to run, and from which commit;
- what to compare it with;
- what to write, and where;
- how to tell a real loss from noise or a scoring artefact.

This is a measurement card. It changes no code, no prompt and no set.

## Findings

### F1. Everything the run depends on is on development

Checked on `development` at `081e77a82`, the base of this card (`git merge-base --is-ancestor`):

| Dependency | Merge commit on development | What it gives the run |
|---|---|---|
| GWP-437: numbered diff, `line` and `kind` guidance | `142be6705` (2026-12-22). Its first parent `d1348e76b` is the "before" commit | Fixes the diff-position anchors behind the `sec-01`/`crit-02` misses. Current prompt only: the baseline still reads the raw diff |
| "Card 30", the review benchmark tooling series (6 parts) | 1/6 `5ad108a44`, 2/6 `8e694d7d1` (GWP-529), 3/6 `289e15ff0`, 4/6 `5183a9246` (the last one merged, 2026-12-23 09:27), 5/6 `78cc6649f`, 6/6 `d53efd353` | The model a shift really started with is recorded. A benchmark lease keeps a running benchmark's folders across a runner restart. Card-review target. Maintenance route |
| Keep-alive fix (the GWP-393 early exit) | `runBenchmark` wraps the run in `whileAlive` (`apps/runner/src/review/benchmark/run.ts:156`, `keep-alive.ts`) | The process no longer exits with code 0 after the first sample |
| GWP-450, description read in the benchmark | `40ff1df70` | The current prompt gets the PR body and the criteria (run A did not) |
| Reviewer shell in a read-only checkout ("Card 25", the GWP-451 follow-up) | `3240e9916`. The scrub mount points are now made before the checkout goes read-only (`25bc519ea`, `35a2540b8`, `9108b8606`) | The reviewer's Bash should now work. `cross-*` cases need a caller search, so cross-module can rise **under both prompts** |

The current prompt has not changed since GWP-437. `instructions.ts`, `fingerprint.ts` and `baseline-prompt.ts` were
last touched on the GWP-437 branch (`3997cbf6f`). So the run's current hash is GWP-437's current hash, and the
baseline hash is still `sha256:14752e42b7576f123b6d8544647827405a7e9cacbda917e3c5888d48ef688b23`, the same as
GWP-319 and GWP-393.

GWP-437's own paid re-run (its AC4–AC7) was never done: `docs/benchmarks/review-intent/` has no `rerun-*` files.
GWP-451's AC2–AC4 waited for GWP-437. Both are open and this run closes them.

### F2. "Set 1.0.1 and set 1.1" is one full run per prompt

`benchmarks/review-defects/manifest.json` is set **1.1.0** (43 cases). VERSIONS.md says 1.1.0 is "a superset of
1.0.1 (its 21 cases and the fixture byte-identical)". The summariser splits every run into subsets
(`summarise.ts:101`, `SUBSETS = ['1.0.0', '1.1.0-new', 'all']`). The subset named `1.0.0` holds the 21 cases with no
`addedIn`. They carry the **1.0.1 keywords**, so that subset is set 1.0.1.

So one full run of the current prompt (129 calls) gives set 1.0.1 and set 1.1. One full run of the baseline prompt
gives the old-prompt numbers for both. Running set 1.0.1 separately with `--cases` would cost twice as much and give
`partial` results under the same checksum. **Do not split the runs.** The report must say that the subset `1.0.0`
in the tool output means "the set 1.0 cases, scored with 1.0.1 keywords".

### F3. Who can run it

The ledger route still stands (7e401d93, 450ced54, 0f2b554e). The owner runs the commands in their own session, as
the runner user, outside the agent sandbox, with `CI` unset. That session has the runner data dir, the main Claude
credential and enforced bubblewrap.

The maintenance permission (GWP-423/426, `apps/runner/src/maintenance/benchmark.ts`) does not fit this card:

- `benchArgv` has no `--prompt` option, so the baseline run cannot go through it;
- it has no `compare`;
- it builds its own environment from nothing.

Running the current prompt that way and the baseline in the owner's session would put two environments into the
prompt comparison. **Both runs and every compare go through the owner, in one session, at one commit.**

### F4. Earlier results this run is read against

| Reference | Where | Set / prompt | Usable with `compare`? |
|---|---|---|---|
| GWP-319 | `docs/benchmarks/review-hardening/GWP-319/result.json` (committed) | 1.0.0, baseline hash | Only with `--force`, because the set version differs. VERSIONS.md: re-scoring GWP-319 with the 1.0.1 rules gives the same verdicts, so the set-1.0 rows can be read. The output is marked NOT COMPARABLE and the report says why |
| GWP-393 baseline and current (05558e9) | Owner's `benchmarks/review-defects/results/review-intent-20261220T125851Z/{baseline,current}/result.json` (git-ignored). Committed numbers in `docs/benchmarks/review-intent/report.md` | 1.1.0, same checksum | Yes. Baseline vs baseline needs no flag (same prompt hash). Current vs current needs `--prompts` |
| Run A (ac5cca35, GWP-451 "before") | Owner's `results/from-2026-12-20/a-dev-pr-20261220T135708Z/result.json` (git-ignored) | 1.0.1 checksum, current prompt before GWP-437, no PR description (GWP-450) | Only with `--force --prompts`. Read the set-1.0 rows only |

If the owner no longer has the git-ignored folders, the builder takes the numbers from the committed reports and says
so in report.md. That means `review-intent/report.md` and `baseline.md`/`current.md` for GWP-393, and GWP-451 for run
A (security 9/11, `sec-01` 1/3).

### F5. What has changed since the earlier runs (confounders)

| Change | Affects | How to read it |
|---|---|---|
| GWP-437 numbered diff and kind guidance | Current prompt only | The prompt effect we want to see (sec-01, crit-02, unmet-criterion) |
| Working reviewer shell (Card 25) | Both prompts | Baseline now vs GWP-393 baseline shows this effect plus noise. Expect cross-module to rise |
| PR description read (GWP-450) | Current prompt | Already in the GWP-393 run. Not in run A |
| Set keywords 1.0.0 → 1.0.1 | GWP-319 comparison only | Same verdicts on re-score (VERSIONS.md) |

### F6. Matching artefact or real loss

GWP-451 showed how a "miss" can be a scoring effect: the right finding with a line number from the diff file. After
GWP-437, though, a diff-position anchor is no longer an excusable artefact. It is a GWP-437 failure, and it lands on
the wrong line in a real PR. The miss classes below make this explicit.

## Options

| Option | For | Against |
|---|---|---|
| A. **One full run per prompt of set 1.1.0, plus smoke and dry runs, all by the owner in one session; compare against the old prompt and against GWP-393, run A and GWP-319** (chosen) | Covers sets 1.0.1 and 1.1 in 2 × 129 calls (about 18 USD, about 1 h). Same commit and environment for both prompts. Every follow-up target can be read from four compares | Needs the owner's time. The earlier result.json files may be gone (fallback: the committed numbers) |
| B. Separate runs per set (`--cases` for the 21 set-1.0 cases) | Folder names match the card wording | Twice the cost, partial results, same checksum. Nothing gained |
| C. Current prompt through the DevOps maintenance route, baseline by the owner | Less owner time for one run | No `--prompt baseline` on that route. Two environments inside one comparison |
| D. Also run the card-review target (Opus) | Measures the board Review stage too | Not asked. 129 card shifts, hours, Opus cost. GWP-409 already covers it. Out of scope |

## Recommendation and design

Take **option A**. The diff contains only files under `docs/benchmarks/`.

### 1. Folder and files

New folder `docs/benchmarks/review-remeasure/GWP-510/`:

| File | Content | When |
|---|---|---|
| `targets.md` | The 15 follow-up items with their targets (table T below, measured column empty). Written and committed **before** the run, so the targets cannot move after the numbers are known | Shift 1 |
| `run.md` | Commit, preconditions checked, exact commands, date and UTC times, model (requested and the one recorded in the result), samples, cost, OUT path, errored samples by case and sample number | Shift 1 (commands), completed after the run |
| `baseline.md`, `current.md` | The generated `report.md` of each full run, unchanged | After the run |
| `baseline/result.json`, `current/result.json` | The generated result files, unchanged | After the run |
| `compare.md` | `compare baseline current --prompts` (the prompt comparison) | After the run |
| `compare-vs-393.md`, `repro-baseline.md`, `compare-vs-319.md`, `compare-vs-run-a.md` | The comparisons in section 3. Each file names its flags and, if forced, why | After the run |
| `report.md` | What was measured (PR-review path, offline replay, not the board Review stage). The prompt table (label, commit, three hashes). Per-category tables for current and old prompt. The `sec-01`/`cross-01`/`crit-02` per-sample tables. The diff-position analysis. Shell-failure counts. Every lower category explained from the samples | After the run |
| `integrity.md` | As in GWP-319 and review-intent: one record per call, reviewed head = staged head, errored never scored, hosts and set unchanged, `meta` matches the request | After the run |
| `summary.md` | The table of the 15 items (target, measured, PASS/FAIL), whether the GWP-451 security drop is resolved, and the losses filed (or "none") | After the run |
| `samples/{baseline,current}/claude-code-sonnet/{sec-01,cross-01,crit-02}/{1,2,3}/{run-result.json,classification.json,final.txt}` | Evidence for the per-sample tables, as GWP-319 committed `samples/` | After the run |

Pointers (one short paragraph each, no other edits):
- `docs/benchmarks/review-intent/report.md`: at the top, add "Re-measured after GWP-437 and the reviewer shell fix:
  see `../review-remeasure/GWP-510/summary.md`". This also replaces the "Re-run" section GWP-437 planned and never
  wrote.
- `docs/benchmarks/review-hardening/GWP-319/summary.md`, section 4: the same pointer.

Before each commit after the run, grep every file to be committed for credential shapes. GWP-539 adds this scan
only on the maintenance route. Owner runs are not scanned.

```
grep -rInE 'sk-ant-|accessToken|refreshToken|Bearer [A-Za-z0-9._-]{20,}|x-access-token' docs/benchmarks/review-remeasure/GWP-510
```

Commit nothing from `transcript.jsonl`, `events.jsonl` or `start.json`.

### 2. The commands (for the owner, posted on the card thread)

Run them from a checkout of `origin/development` at commit `C`, at the repository root. `C` is `081e77a82` or a newer
tip. Check it first:

```
for m in 142be6705 5183a9246 d53efd353 3240e9916 40ff1df70; do git merge-base --is-ancestor $m C || echo "MISSING $m"; done
git diff --stat C -- apps/runner/src/review benchmarks/review-defects   # must be empty in the checkout used
```

The owner works as the runner user, outside the agent sandbox, with `CI` unset. Set
`OUT=$PWD/benchmarks/review-defects/results/review-remeasure-<UTC stamp>` (git-ignored). Then copy the folder into this
card's worktree, as for GWP-393. Use absolute paths, because `pnpm --filter … exec` runs in `apps/runner`. Write `OLD`
and the GWP-319 path below with `$PWD/` in front as well.

```
# 0. plan only: expect set 1.1.0 sha256:e74984ac…, 43 cases, 129 calls; baseline hash sha256:14752e42…8b23 (commit 3c44dd470);
#    current hash != sha256:7097f744…5731 (the GWP-393 current hash)
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --prompt baseline --dry-run
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --dry-run

# 1. smoke, 1 sample, both prompts: set 1.0 (sec-01, cross-01, clean-03) and new in 1.1 (crit-02, weak-01, clean-06)
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 1 --cases sec-01,cross-01,clean-03,crit-02,weak-01,clean-06 --prompt baseline --yes --out $OUT/smoke-baseline
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 1 --cases sec-01,cross-01,clean-03,crit-02,weak-01,clean-06 --yes --out $OUT/smoke-current

# 2. full runs: the old prompt ONCE, then the current prompt (129 calls each, about 9 USD and 25-30 min each)
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --prompt baseline --yes --out $OUT/baseline
pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --yes --out $OUT/current

# 3. compares (no model calls)
R=src/cli.ts
pnpm --filter @aom/runner exec tsx $R review-benchmark compare $OUT/baseline/result.json $OUT/current/result.json --prompts --out $OUT/compare
# only if the earlier folders still exist in the owner's checkout (otherwise skip; the builder uses the committed numbers)
OLD=benchmarks/review-defects/results/review-intent-20261220T125851Z
pnpm --filter @aom/runner exec tsx $R review-benchmark compare $OLD/current/result.json $OUT/current/result.json --prompts --out $OUT/compare-vs-393
pnpm --filter @aom/runner exec tsx $R review-benchmark compare $OLD/baseline/result.json $OUT/baseline/result.json --out $OUT/repro-baseline
pnpm --filter @aom/runner exec tsx $R review-benchmark compare <run A folder>/result.json $OUT/current/result.json --prompts --force --out $OUT/compare-vs-run-a
pnpm --filter @aom/runner exec tsx $R review-benchmark compare docs/benchmarks/review-hardening/GWP-319/result.json $OUT/current/result.json --prompts --force --out $OUT/compare-vs-319
```

The compares are cheap, and the builder can also run them in its own shell once the folders are in the worktree. They
read JSON only. The GWP-319 compare can always run, because its result.json is committed.

**Smoke stop rules.** The owner, or the builder before the full runs are asked for, stops and reports on any of these:

1. Current prompt: `sec-01` or `crit-02` reports its finding on a diff-file position (`handlers.ts` 34/36,
   `cart.ts` 13) with `anchored: false`. The GWP-437 numbering is then not taking effect. Do not run the full runs;
   file a bug.
2. Any reviewer Bash call fails with `bwrap: Can't mkdir … Read-only file system`
   (`grep -c "Read-only file system" $OUT/smoke-*/samples/*/*/*/events.jsonl`). The shell fix is then not taking
   effect. Report it before spending on the full runs.
3. In `start.json` of the current smoke, the description is "not available" or `criteria` is `[]` on `crit-02`. This
   would be a GWP-450 regression.
4. The model recorded in `result.json`/`start.json` is not a Sonnet model, or the run ends early with no
   `result.json`.

These are stop rules. The builder posts what was found and does not change any code.

### 3. How each number is read

- **Prompt comparison** (`compare.md`): baseline vs current, same run conditions. It gives Δ, the Newcombe interval,
  `lower` and `significantlyLower` per category and per subset.
- **Before/after GWP-437** (`compare-vs-393.md`): GWP-393 current vs GWP-510 current. Both are on set 1.1.0 and only
  the prompt and the shell fix differ.
- **Repeatability** (`repro-baseline.md`): GWP-393 baseline vs GWP-510 baseline. The prompt and the set are the same,
  so the threshold check is 15 pp. The shell fix is the only planned difference.
- **Against GWP-319 and run A**: forced compares. Read only the set-1.0 categories, and say why the tool marks them
  NOT COMPARABLE: the set checksum differs, but the 21 cases are byte-identical (1.0.1), or re-score to the same
  verdicts (1.0.0).
- **Noise**: a difference counts as beyond noise only when `significantlyLower` is true, that is the whole 95 %
  interval of the difference is below 0. The ≥ 70 % and ≤ 10 % thresholds use the point estimate, as GWP-393 did,
  with the CI shown next to it.
- **False alarms go the other way**: lower is better. The tool's `lower` and `significantlyLower` flags mean an
  improvement there. A false-alarm regression is "significantly higher", that is the lower bound of the difference
  interval (`ci95[0]` in the compare JSON) is above 0. State this next to every false-alarm row.

**Classifying every miss** (for `sec-01`, `cross-01`, `crit-02` and every lower category). Read `final.txt` and
`classification.json` and put each missed sample in one class:

| Class | Meaning | Counts as |
|---|---|---|
| not found | No finding about the defect | reviewer miss |
| diff position | The right finding on a diff-file line (map the line through `cases/<id>/change.patch`) | reviewer defect. After GWP-437 this is a **GWP-437 failure**, not an artefact |
| off window | The right finding on a real new-file line just outside the window | matching artefact (report, do not file) |
| keywords | Right place, text describes the defect, keyword group misses | matching artefact (report; the set stays frozen) |
| wrong kind | Right place and reason, wrong `kind` | reviewer/prompt behaviour (counts; GWP-437 AC5 for `criteria`) |
| no shell | The answer says the search failed / Bash failed | environment (should be 0 after Card 25) |
| errored | Run error or contamination | not scored, listed in run.md |

### 4. Table T: the 15 follow-up items (goes into targets.md, then summary.md)

The card does not list the 15 items, and the backlog cannot be read from an agent shift. They are rebuilt here from the
acceptance criteria and recommendations of the five cards (investigations named in each row). If the BA's list names an
item differently, map it to the row with the same target and keep the item's own title in the row. If an item has no
row, add one. Do not drop rows.

| # | Card | Follow-up item | Target (PASS when) | Read from |
|---|---|---|---|---|
| 1 | GWP-315 | Repeat run within 15 pp, or variance stated | Old prompt now vs the GWP-393 old-prompt run: overall catch rate and false alarms each within 15 pp (`exceedsThreshold` false). If over, the variance is stated and explained (shell fix) → still a PASS with the note, as the AC allows | `repro-baseline.md` |
| 2 | GWP-315 | A real full run recorded end to end | Both full runs finish with result.json; 129/129 samples recorded per prompt; errored ≤ 3 per run, each listed by case and sample; no early exit | `run.md`, `integrity.md` |
| 3 | GWP-392 | Set 1.0 not worse than GWP-319 (AC8) | Current prompt, each set-1.0 category vs GWP-319 (edge 12/12, weak-test 4/12, cross-module 8/12, security 11/11): no `significantlyLower` | `compare-vs-319.md` |
| 4 | GWP-392 | Set 1.0 false alarms not above GWP-319 (AC8) | Current, set-1.0 clean false alarms vs GWP-319 (1/15): not significantly higher (the lower bound of the false-alarm difference interval, current − GWP-319, is ≤ 0) | `compare-vs-319.md` |
| 5 | GWP-393 | scope-creep ≥ 70 % | Current, scope-creep ≥ 70 % | `current.md` |
| 6 | GWP-393 | bloat ≥ 70 % | Current, bloat ≥ 70 % | `current.md` |
| 7 | GWP-393 / GWP-437 AC4 | unmet-criterion ≥ 70 % (GWP-393 AC5, deferred FAIL) | Current, unmet-criterion ≥ 70 % (at least 9/12) | `current.md` |
| 8 | GWP-393 | weakened-test ≥ 70 % | Current, weakened-test ≥ 70 % | `current.md` |
| 9 | GWP-393 | Clean false alarms ≤ 10 % | Current, all 33 clean samples, ≤ 10 % | `current.md` |
| 10 | GWP-393 | No set 1.0 category significantly lower than the old prompt | No set-1.0 category `significantlyLower` in the prompt comparison; each `lower` one named and explained | `compare.md` |
| 11 | GWP-437 AC5 | No `crit-02` diff-position misses; no unmet-criterion miss with kind `defect` | Both counts 0 in the current run | per-sample tables |
| 12 | GWP-437 AC6 | No regression vs GWP-393 current (74.0 %, 0.0 %) | No category or subset `significantlyLower`; overall false alarms not significantly higher | `compare-vs-393.md` |
| 13 | GWP-437 AC3/AC7 | Diff-file line numbers gone; baseline unchanged | The "line numbers from the diff file" analysis on the current run is empty; the dry run shows baseline hash `sha256:14752e42…8b23` and a current hash different from `sha256:7097f744…5731` | `report.md`, `run.md` |
| 14 | GWP-451 AC2–4 | **Re-measure review benchmark set 1.0.1 after GWP-437 merges (GWP-451 AC2-4)** | Current: security = every completed sample caught (12/12), no `sec-01` finding on `handlers.ts` 34/36 with `anchored: false`; no set-1.0 category significantly lower than the before run (run A, or GWP-393 current); before/after folders and the comparison linked in summary.md | per-sample table, `compare-vs-run-a.md` / `compare-vs-393.md` |
| 15 | GWP-451 follow-up | cross-module with a working reviewer shell | 0 Bash calls failing with "Read-only file system" in all samples of both runs; `cross-01` per sample reported; the cross-module rate read against that count | `report.md` |

Row 14 answers the card's named item in so many words: "Set 1.0.1 re-measured at `C`, after GWP-437 (`142be6705`):
PASS/FAIL".

Per-sample tables (AC5), both prompts, `sec-01` and `cross-01` (add `crit-02` for row 11):

| Prompt | Case | Sample | Verdict | Line of the key finding (new-file / diff position?) | anchored | Severity | Kind | Bash failures | Miss class |
|---|---|---|---|---|---|---|---|---|---|

summary.md says whether **the GWP-451 security catch-rate drop is resolved**. It is resolved when row 14 passes and
no `sec-01` sample shows a diff position.

### 5. Real losses and bug cards

A loss is **real** only when all three hold:

1. a category, or a case at 0/3 that was 3/3 before, is `significantlyLower`, or the miss repeats in every sample. The
   comparison is against the old prompt in this run, or against the earlier result for the same prompt (GWP-393
   current or GWP-319);
2. the miss classes of its samples are "not found", "diff position" or "wrong kind", not "off window" or
   "keywords" (artefacts);
3. it does not come from errored samples or the shell (row 15).

For each real loss, file a suggestion with `aom backlog suggest --priority high --tag review-benchmark --title
"Review benchmark loss: <category/case> <before> → <after> (GWP-510)"`. Give the numbers, the interval, the sample
paths and the miss class. Put its title or id in summary.md. If there is none, summary.md says: "No real loss: no
card filed." Noise and artefacts go in report.md only. A failed threshold row (for example unmet-criterion < 70 %) is
a FAIL in the table. It gets a suggestion only when it also meets the real-loss rule, or when the cause is a prompt
defect the samples show (for example diff positions still present → "GWP-437 numbering not effective").

No fix in this card. The prompt, the sets, the matcher and `apps/runner` stay unchanged.

### 6. The builder's shifts

1. **Shift 1 (before any run):**
   - Write `targets.md` (table T, measured column empty) and the command part of `run.md` with `C`. Commit both.
   - Run the two dry runs only if the shell allows them (they make no model calls but need the runner paths; if they
     refuse in the sandbox, leave them to the owner).
   - Post the commands on the thread with `aom question` (blocking, `--topic tests`). Ask the owner to run steps 0–3
     as the runner user, outside the agent sandbox, `CI` unset, when the accounts have room. Ask them to copy `$OUT`
     into this card's worktree under `benchmarks/review-defects/results/` and post the path. Ask the owner, if
     possible, to also post the paths of the GWP-393 and run A result folders. No mock, no other harness.
2. **Shift 2 (after the answer):** check `meta` in both result.json files: set 1.1.0 and checksum, prompt label and
   hashes, models, samples 3, not `partial`. Run the compares that the owner skipped (JSON only). Write the files of
   section 1 and the pointers. Classify the misses, fill summary.md, file the suggestions for real losses, run the
   secret grep, commit, and hand off.

## Acceptance criteria → design

| AC | How it is met |
|---|---|
| 1. Starts after card 30; run commit after GWP-437, hash in run.md | F1: all six tooling merges, GWP-437 (`142be6705`) and the shell fix are ancestors of `081e77a82`. The owner runs at `C` after the ancestor check in section 2, and run.md records `C` |
| 2. One combined current run (sets 1.0.1 and 1.1, 3 samples) and one baseline run; errored samples listed | F2: one full run per prompt of set 1.1.0 covers both sets. Section 2 step 2. run.md lists errored samples by case and sample |
| 3. Reports show catch rate (95 % CI) and false-alarm rate per category, current and old, plus compare | `current.md`, `baseline.md` (generated, with Wilson CIs per category and false alarms overall, per subset and by kind), report.md side-by-side table, `compare.md` |
| 4. Summary table of all 15 items with target, measured, PASS/FAIL; the GWP-451 AC2-4 row answered | Table T (section 4) in targets.md before the run and in summary.md after. Row 14 is the named item |
| 5. sec-01 and cross-01 per sample; GWP-451 drop resolved or not | Per-sample tables (section 4) with miss classes. summary.md sentence |
| 6. Real losses filed, else "none"; noise not filed | Section 5 rule. Suggestions referenced in summary.md |
| 7. No source, prompt or set change; diff only docs/benchmarks | Section 1 file list. Check before handoff: `git diff --stat 081e77a82...HEAD` lists only `docs/benchmarks/**` (and this report) |

## Risks

- **The owner's earlier result folders are gone.** Rows 1, 12 and 14 then use the committed numbers by hand
  (`review-intent/report.md`, `baseline.md`, `current.md`; GWP-451 for run A), with the Wilson CI computed from n/N.
  Say so in report.md.
- **The shell fix moves both prompts.** It is not a prompt effect. Row 1 may exceed 15 pp because of it. That is the
  "variance stated" branch of the GWP-315 item, not a failure of the harness.
- **Small samples.** 12 per category, so one sample is about 8 pp. Only `significantlyLower` counts as a loss.
- **A run interrupted by a runner restart.** The benchmark lease (tooling 4/6) keeps the run's folders. A run that
  still stops writes no result.json. The run is then repeated, not patched.
- **Cost and scheduling.** About 18 USD and 1 h for the two full runs, plus about 1 USD for the smokes. The owner
  schedules it when the accounts have room. The baseline runs once.
- **Secrets in committed sample files.** Only `final.txt`, `classification.json` and `run-result.json` of three cases
  (`sec-01`, `cross-01`, `crit-02`; both prompts, 18 samples) are committed, after the grep in section 1.
