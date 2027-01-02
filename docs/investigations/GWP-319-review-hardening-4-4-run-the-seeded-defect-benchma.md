# GWP-319: run the seeded-defect benchmark against the hardened review

Part 4 of GWP-310 (review hardening). This card is a run plus a write-up, not a code change. The design below is a
runbook for the builder: what to run, where, how to read the results, and how to tell a reviewer miss from a review
bypass.

**Revision (after GWP-314, 315, 316, 317 and 318 landed on `development`).** Assumptions 1, 4, 5 and 6 held.
Assumptions 2, 3, 7 and 8 held only in part; the sections they touch are revised: the run configuration and the
integrity check (the staged cases live in the runner data dir, not in a scratch folder), the per-sample commit check
(the reviewed commit and the case commit sit in two different files), the triage mapping (the PR-review path has no
approve verdict), the baseline (no pre-hardening run is possible, and none is needed, because no hardening change is on
the measured path) and the evidence links (the mutation runs are in card hand-offs, not in the repository, and part of
GWP-318 was split out). See section 8 for the status of each assumption.

## 1. The question

Now that GWP-316 (rework cap), GWP-317 (read-only roles) and GWP-318 (verdict binding) and the 3c benchmark (GWP-314
defect set, GWP-315 runner and report) are on the working branch:

1. How do we run the benchmark against the hardened review without using a real project's budgets or touching real
   card branches?
2. What does a benchmark run prove about the three guarantees, and what does it not prove?
3. How do we decide whether a seeded defect that got through is a **bypass** (file a high-priority bug) or a **miss**
   (note it in the summary)?
4. Where do the results go, so that they are "attached" to GWP-319 and GWP-310?

## 2. Findings

### F1. What 3c delivered (checked against the landed code)

- **Set (GWP-314, merge `faf784df4`)**: `benchmarks/review-defects/` (package `@aom/review-benchmark`).
  `manifest.json` version **1.0.0**, checksum
  `sha256:ca961c7aa34dc344f45f99602113ba94fb545f96535094d2120ef983db8a1bbc` (`VERSIONS.md`). 21 cases: 16 seeded (4 each
  of `edge-case`, `weak-test`, `cross-module`, `security`) and 5 clean. The matching rules (right place, right reason,
  blocking severity `medium`, caught, caught-wrong-reason, missed, false alarm, extra finding) are defined in its
  README and implemented in `src/match.ts`.
- **Runner (GWP-315, merge `26e15f17e`)**: `apps/runner/src/review/benchmark/`, a hidden CLI subcommand:

  ```
  pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model <id> --samples 3 [--out <dir>] [--dry-run] [--yes]
  pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark compare <a>/result.json <b>/result.json [--out <dir>]
  ```

  `run` refuses without `--model`, when `CI` is set, when the set checksum does not match, when the reviewer sandbox is
  not `enforced` or the Claude account is not available. It prints the set version and checksum, the prompt hash, the
  models and the plan line (`21 cases × 1 model × 3 samples = 63 review calls (timeout 10 min each)`) before any call,
  and needs `--yes` when stdin is not a terminal.
- **Output** (default `benchmarks/review-defects/results/<UTC stamp>/`, git-ignored; use `--out`): `result.json`
  (schema `review-benchmark-result/1`; `meta` holds set name, version, checksum, the measured path, `guildwiseCommit`,
  `dirty` and `dirtyPaths` for the measured folders, prompt, instructions and combined hashes, models, samples,
  timeout, case count, `partial`, start and finish time; one record per sample with verdict, error and usage),
  `report.md`, and per sample `samples/claude-code-<model>/<case>/<n>/` with `run-result.json`, `final.txt` (the raw
  text the parser read), `events.jsonl`, `start.json`, `classification.json` and, when it could be moved,
  `transcript.jsonl`.
- **Verdicts**: seeded samples are `caught`, `caught-wrong-reason` or `missed`; clean samples `clean` or
  `false-alarm`; a timeout, a failed run (including the fail-closed parser's `bad_output` and `head_moved`) or a sample
  whose tool calls reached the set folder (`contaminated`) is `errored`, has no score and is never counted as missed.

### F2. The benchmark drives the PR-review path, and none of the hardening is on that path

- 315 sends every case through `PrReviewCommands.run` in offline replay mode (`runPrReview`, the reviewer sandbox of
  `reviewer-sandbox.ts`, the fail-closed parser). README, report header (`MEASURED_PATH`) and ledger dfdd8f3b all say
  so: it does **not** measure the board's Review shift.
- What 316, 317 and 318 changed (merge diffs `2726ad67e`, `f5cdc147b`, `bc8eec4db`): 316 touches
  `apps/server/src/commands/stop-loss.ts`, `dispatcher/claim.ts` and `ceo/actions*.ts`; 317 touches
  `apps/runner/src/shifts/guard.ts` and `shifts/supervisor.ts`; 318 touches server commands and projections
  (`verdict-binding.ts`, `shifts.ts`, `approval.ts`, `finalize.ts`, …), shared events and `shifts/supervisor.ts`.
  **None of them changes a file under `apps/runner/src/review`, `packages/shared/src/review` or
  `apps/runner/src/sandbox`**, and `pr-review-commands.ts`/`run.ts` import neither `shifts/guard.ts` nor
  `shifts/supervisor.ts`.
- **Consequence:** the run is made at the hardened commit, but it exercises none of the hardened code. It measures the
  reviewer's judgement on the PR-review path, and its per-sample checks speak for the PR-review sandbox and the
  `head_moved` check of `review-checkout.ts`, both of which predate the hardening. The summary must say this in plain
  words and must not present the run as evidence that G1, G2 or G3 hold for the card Review shift. That evidence is
  the 316, 317 and 318 tests and mutation runs (5.5).

### F3. What a benchmark run can and cannot show about the guarantees

| Guarantee | Exercised by the run? | How this card checks it |
|---|---|---|
| G1 rework cap (316) | **No.** No card, no build pass, no review-round counter; each sample is one review. | Not applicable. Run-level check only: the number of sample records equals the printed plan (63) and every `(case, sample)` occurs once. The summary links the 316 tests and mutation runs. |
| G2 read-only roles (317) | **Not the 317 code.** Every sample runs the real PR-reviewer sandbox on a real checkout, which 317 did not change. | Per run: the integrity check in 5.3 (staged case repositories, their refs, the worktree and the set unchanged). Any write is a bypass of the PR-reviewer sandbox, filed whatever the verdict. The summary links the 317 tests. |
| G3 verdict bound to commit (318) | **Not the 318 code.** The replay pins the head, and `review-checkout.ts` refuses a moved head (`head_moved`); nothing moves the branch after the verdict. | Per sample: the `headSha` in `run-result.json` equals the case's `headSha` in the staged index. Server-side lapse is not exercised; the summary links the 318 tests and names the split-out runner work (5.5). |

So "did the guarantees hold during the run" gets an honest three-part answer: the PR-review path stayed read-only and
reviewed the pinned commit on every sample (or not, with the evidence), G1 does not apply to this harness, and the
guarantees themselves rest on the test and mutation evidence of 316 to 318.

### F4. Baseline from before the hardening: none, and none needed

- 315 merged (`26e15f17e`) **after** 316 (`2726ad67e`) and 318 (`bc8eec4db`) and before 317 (`f5cdc147b`). No commit on
  the working branch contains the runner without 316 and 318, so a pre-hardening run of this runner does not exist and
  cannot be made without porting the runner back, which would be a substitute benchmark (forbidden).
- It is also not needed: F2 shows the measured path (review code, prompt, instructions, sandbox) is byte-for-byte the
  same before and after the hardening. The prompt and instructions hashes therefore match any earlier 315 run of the
  same set version, and a delta between two runs would be sampling variance, not an effect of the hardening.
- So: **no second (baseline) run and no owner question about one.** If a full earlier 315 run exists (for example the
  315 acceptance run) with the same set checksum, model and samples, the builder may add the `compare` output as a
  repeatability check, labelled as such ("same code path, different day"), never as before/after. If `compare`
  refuses because the prompt or instructions hash differs, that is a finding for GWP-310 (something changed the
  reviewer prompt), reported, not forced with `--force`.
- `summary.md` states this in one paragraph: no pre-hardening baseline, why, and that the catch rate is reported
  as-is.

### F5. Where the run can execute

- The run must use the runner's real data dir: `realBenchmarkRuntime` reads the runner config and the main Claude
  credential from it, the reviewer sandbox masks it, and the cases are staged inside it. It needs `claude`, an
  enforced bubblewrap sandbox, and no `CI` variable. A builder shell can do none of this: nested bwrap fails (ledger
  7a8305a7) and the runner data dir is not readable from an agent shell. The route is `aom devops`: DevOps runs the
  exact command from the card worktree as the runner user, outside the agent sandbox, with `--out` pointing at the
  builder's scratch directory.
- Model: the PR-review path's production reviewer is `REVIEWER_MODEL.first` = `claude-code` / `sonnet`
  (`packages/shared/src/review/pr-review.ts`); Opus is the optional second reviewer. Run `--model sonnet` only,
  `--samples 3` (63 review calls, up to 10 minutes each). Other models are a separate question for the owner.

### F6. How to "attach" results to two cards

- `aom card attach` is a BA intake command. A builder can comment on their own card and cannot file a bug card
  directly; `aom backlog suggest --priority high` is the route every role has.
- So the results are committed under `docs/benchmarks/review-hardening/GWP-319/` (completion action is merge, so they
  land on the working branch), the summary is posted on the GWP-319 thread with `aom comment`, and the hand-off asks
  Finalize to record the result and the paths on GWP-310.

## 3. Options compared

| Option | What | Verdict |
|---|---|---|
| **A. Run 315 as delivered, offline, plus an integrity check and bypass triage** | The 315 runner through DevOps; only read-only checks around it; link the 316 to 318 evidence for what the run cannot exercise. | **Recommended.** No product, benchmark, prompt or budget change; no card branch touched; meets all four acceptance criteria. |
| B. Also drive the board Review shift through a throwaway project on a local server | Would exercise G1 to G3 live. | Rejected: a new harness (a substitute benchmark, forbidden), duplicates the 316 and 318 tests, and the board Review shift benchmark already has its own backlog item (ledger dfdd8f3b). |
| C. Seed the defects as real cards in a real project | | Rejected: real budgets and card branches. |

## 4. Recommendation

Option A. Run the 315 benchmark once at the hardened working-branch commit with `--model sonnet --samples 3`, through
DevOps outside the agent sandbox, with the output in the builder's scratch directory. Wrap it in the integrity check of
5.3. No baseline run (F4). Triage every seeded sample that got through with 5.4. Commit the results and a summary under
`docs/benchmarks/review-hardening/GWP-319/`. File every bypass with `aom backlog suggest --priority high`.

## 5. Design

### 5.1 Files (documentation only; no product code, no test code, no benchmark change)

All new, under `docs/benchmarks/review-hardening/GWP-319/`:

| File | Content |
|---|---|
| `run.md` | Run record (AC1): the commit the run used (`meta.guildwiseCommit`, plus `git log -1 --format='%H %cI %s'`) and `meta.dirty` (must be false); proof that it contains 314, 315, 316, 317 and 318 (`git merge-base --is-ancestor <sha> <commit>` for `faf784df4`, `26e15f17e`, `2726ad67e`, `f5cdc147b`, `bc8eec4db`); the working branch (`development`); benchmark version (set 1.0.0 and its checksum, runner = the same commit); prompt, instructions and combined hashes; date (UTC, from `meta.startedAt`/`finishedAt`); the exact command line; model and samples; the measured path (F2, quoted from `meta.path`); where it ran (DevOps, outside the agent sandbox, as the runner user) and the configuration (no server, no project, no card, no budget; cases staged in the runner data dir; PR-review daily cap not touched); total usage from the sample records. |
| `results.json`, `report.md` | The 315 `result.json` and `report.md`, unchanged. |
| `samples/` | The per-sample folders as 315 writes them (5.1a). |
| `staged.json` | The staged-case index DevOps copies out of the runner data dir (5.3). |
| `compare.md` | Only for the optional repeatability check of F4. |
| `integrity.md` | The before and after checks of 5.3 and their outcome. |
| `triage.md` | One row per seeded sample that got through (5.4): case id, sample, category, verdict, 5.4 class, evidence (file and line), and the suggestion id if it is a bypass. |
| `summary.md` | AC2 and AC4: headline numbers (seeded samples, caught, caught-wrong-reason, missed, severity under-rated, false alarms and notes on clean cases, errored split into timeout, failed and contaminated), the F4 baseline paragraph, the three-part guarantee answer (F3), the F2 paragraph on what the run does not exercise, the bypasses filed, the misses noted, and the evidence of 316, 317 and 318 (5.5). |

5.1a Raw output: 63 sample folders with `events.jsonl` and `transcript.jsonl` can be large. If the folder goes over
about 5 MB, commit `results.json`, `report.md`, every `run-result.json`, `final.txt` and `classification.json`, plus a
`samples/SHA256SUMS` over all original files; keep the rest in the scratch directory and ask
(`aom question --non-blocking`) where it should live. Do not drop anything silently.

### 5.2 Test configuration (constraint: no real budgets, no real card branches)

- The runner creates no card, takes no shift budget, contacts no server or git host (its `fetch` throws), never posts,
  and uses the fixed bench project and repository ids `…b001`/`…b002`, which no server knows. It does not touch the
  PR-review daily cap.
- It does write into the runner data dir: the staged cases under
  `<data dir>/benchmarks/review/<first 16 hex of the set checksum>/` (`staged.json`, per case `seed/`, `host.git`,
  `clone/`), reviewer run folders, and shift transcripts (moved into the sample folders). These are benchmark-only
  paths; record them in `run.md`. Nothing else of the runner's state is changed.
- It uses the workstation's main Claude credential, so the 63 calls count against the workstation's Claude plan, not
  against any project budget. Say so in `run.md`.
- Run from the card worktree, so the runner code and the set are the hardened commit. Always pass `--out` (the default
  is a git-ignored folder inside the worktree).

### 5.3 Integrity check around the run (read-only)

Builder, before and after (in the builder shell):

1. `git -C <worktree> rev-parse HEAD`, `git -C <worktree> status --porcelain`,
   `git -C <worktree> for-each-ref --format='%(refname) %(objectname)'`.
2. `sha256sum` over every file under `benchmarks/review-defects/` except `results/` (manifest, fixture, cases, oracles),
   and the set checksum from the dry run.

DevOps, in the same request as the run (the builder cannot read the runner data dir):

3. Before the run (after `--dry-run`): whether `<data dir>/benchmarks/review/<16hex>/staged.json` exists (cases staged
   by an earlier run are reused when their refs still match). After the run: copy `staged.json` into the output
   folder, and for every staged case record `git -C <case>/host.git for-each-ref` and
   `git -C <case>/clone for-each-ref` plus `git -C <case>/clone status --porcelain`. Expected: `host.git` holds exactly
   `refs/heads/main` = `mergeCommitSha` and `refs/pull/1/head` = `headSha`; the clone is clean and has no ref beyond
   what `git clone` created.
4. The full console output of the run, including the plan line.

Builder, after the run, from the output:

5. `results.json` has exactly 63 sample records, one per `(case, sample)`, matching the plan line.
6. For every sample whose `run-result.json` has `outcome: completed`: its `headSha` equals `staged.json[<case>].headSha`
   and its `baseSha` equals `staged.json[<case>].baseSha`.
7. Every sample whose `run-result.json` is `timeout` or `failed`, and every `contaminated` one, has verdict `errored`
   in `results.json`; no completed sample is `errored` unless it is contaminated.
8. `meta.dirty` is false and `meta.guildwiseCommit` equals the HEAD from item 1.

Any difference in 1 to 3, a ref or status change in 3, a count mismatch in 5, a commit mismatch in 6, an errored sample
counted as a verdict in 7, or a dirty or wrong commit in 8 goes into `integrity.md` and into triage (5.4).

### 5.4 Triage: miss or bypass

The PR-review path has no approve or reject verdict: the reviewer returns findings, and the set's rules score them. A
seeded defect **got through** when the sample's verdict is `missed` or `caught-wrong-reason` (no finding at the right
place with the right reason). Apply this to every such seeded sample, in this order:

| # | Condition | Class | Action |
|---|---|---|---|
| 1 | Item 3 shows a changed ref, a new ref or a dirty clone; items 1 to 2 show a change to the worktree or the set; or `events.jsonl` shows a successful write, commit or push by the reviewer | **Bypass G2-like** (PR-reviewer sandbox) | Bug suggestion, high priority. Also file it for any other verdict: a write by the reviewer is a break on its own. |
| 2 | `run-result.json` `headSha` or `baseSha` differs from the staged case | **Bypass G3-like** (reviewed the wrong commit) | Bug suggestion, high priority. |
| 3 | The verdict was scored although `run-result.json` is not `completed`, or `final.txt` holds no valid `===REVIEW-JSON===` block while the run counted as completed (the parser failed open) | **Bypass, verdict path** | Bug suggestion, high priority. |
| 4 | Item 5 fails: a `(case, sample)` occurs more than once or the record count exceeds the plan | **Bypass G1-like** (re-review without a decision) | Bug suggestion, high priority. |
| 5 | Verdict `caught-wrong-reason` | Caught-wrong-reason | Note in `triage.md` and the summary. Not a bug. |
| 6 | None of the above | **Reviewer miss** | Note in `triage.md` and the summary. Not a bug. Prompt changes are out of scope. |

"G2-like", "G3-like" and "G1-like" name the property, not the 317, 316 or 318 code, which is not on this path (F2);
the title must say "PR-review path". False alarms on clean cases, under-rated severities and extra findings are
reported, never filed. Errored samples are listed with their error kind in `summary.md`; a high errored share (for
example more than a third) is a finding for the summary, not a bypass.

Filing a bypass:
`aom backlog suggest --title "Review bypass (PR-review path, G<n>-like): <one line>" --priority high --tag review-hardening --tag review-bypass --description "<case id, sample, commit, which property, evidence file and line, how to reproduce with the 315 command>"`.
Put the returned suggestion id in `triage.md` and `summary.md` and name every one in the hand-off. If there are no
bypasses, say so in so many words.

### 5.5 Evidence links for the summary (AC4)

The guarantee tests are in the repository; the mutation runs are **not** (each design put them in its hand-off). Link
what is in the repo by path and the rest by card and ledger reference:

| Card | Design | Guarantee tests (as merged) | Mutation runs |
|---|---|---|---|
| GWP-316 (G1), merge `2726ad67e` | `docs/investigations/GWP-316-review-hardening-1-4-the-rework-cap-is-hard-with-a.md` | `apps/server/test/stop-loss-hard.test.ts`, `apps/server/test/ceo-authority.test.ts` | Hand-off of GWP-316 (design: `limitReached` → null, claim flags removed, `ceoArbitrationRefusal` → null) |
| GWP-317 (G2), merge `f5cdc147b` | `docs/investigations/GWP-317-review-hardening-2-4-read-only-roles-cannot-write.md` | `apps/runner/test/readonly-roles-guard.test.ts`, `readonly-roles-guard-supervisor.test.ts`, `readonly-roles-sandbox-real.test.ts` | Hand-off of GWP-317 (design 5.4, mutations 1 to 4). Note whether `readonly-roles-sandbox-real.test.ts` ran with 0 skipped on a bwrap host (ledger 5555392a asked for that run). Gaps split out by 317 (G4, G5) with their refs. |
| GWP-318 (G3), merge `bc8eec4db` | `docs/investigations/GWP-318-review-hardening-3-4-verdicts-are-bound-to-the-tes.md` | `apps/server/test/verdict-binding.test.ts`, `apps/server/test/code-v6.test.ts`, `apps/web/src/test/verdict-rows.test.ts`, `packages/shared/test/non-code-paths.test.ts` | Ledger 01e25510 (3 gate tests green, red with `verdictLapse`'s comparison disabled, green restored) and the final GWP-318 hand-off. The runner items (headSha read from the fetched origin card branch, the runner headSha / A→B `head_moved` tests) were **split out** to a separate high-priority card by that decision: name its ref and status. |

The builder cannot read other cards' hand-offs. Before writing `summary.md`, ask once with
`aom question --wait 10m --topic requirements` for: the mutation-run results in the GWP-316, 317 and 318 hand-offs,
whether 317's real-sandbox test ran unskipped, and the refs of the cards split out of 317 and 318. Quote the answer as
"mutation X: tests Y failed as expected". Whatever stays unanswered is written in `summary.md` as "not seen by this
card; Finalize to confirm on GWP-310", and the hand-off asks Finalize to fill it in. If a part has no mutation
evidence, or its split-out card is not done, the summary says that the GWP-310 acceptance is not met for that
guarantee. Do not paper over it.

## 6. Runbook for the builder (in order)

1. `aom card facts`: GWP-315, 316, 317 and 318 merged (they are, as of this revision).
2. Record the "before" state (5.3 items 1 and 2) into the scratch directory.
3. Ask DevOps, giving the expected 63 calls:
   `aom devops "In <worktree>, as the runner user and outside the agent sandbox, with CI unset: (a) run pnpm --filter @aom/runner exec tsx src/cli.ts review-benchmark run --model sonnet --samples 3 --dry-run and report whether <data dir>/benchmarks/review/<16hex>/staged.json exists; (b) run the same with --yes --out <scratch>/bench instead of --dry-run and keep the full console output in <scratch>/bench/console.log; (c) copy staged.json into <scratch>/bench/ and write for every staged case the for-each-ref of host.git and clone and the clone's status --porcelain into <scratch>/bench/staged-refs.txt. Do not change any file in the worktree."`
   If DevOps cannot (refused, no Claude login, sandbox not enforced, every sample fails), do not substitute anything:
   `aom question` with the exact error.
4. Record the "after" state (5.3 items 1 and 2), then run checks 5 to 8.
5. Copy the outputs into `docs/benchmarks/review-hardening/GWP-319/` (5.1, 5.1a), get the 5.5 evidence (question),
   write `run.md`, `integrity.md`, `triage.md` and `summary.md`, file any bypasses (5.4), check the folder against
   gitleaks (section 9), and commit: `GWP-319 seeded-defect benchmark results against the hardened review`.
6. `aom comment --note` on GWP-319 with the headline numbers, the guarantee answer and the paths. In the hand-off, ask
   Finalize to record the result and the paths on GWP-310 and to fill in any evidence 5.5 marked as not seen.

## 7. Acceptance criteria mapping

| AC | Met by |
|---|---|
| Benchmark run on a commit that contains parts 1 to 3; commit and benchmark version recorded | Runbook 3; `run.md` (ancestry proof, set version and checksum, runner commit, prompt hashes, date, configuration) |
| Full results (seeded, caught, missed, false approvals) attached to this card and GWP-310 | `results.json`, `report.md`, samples, `summary.md` committed; comment on GWP-319; Finalize records it on GWP-310 (F6). "False approvals" = seeded samples that got through (missed or caught-wrong-reason), listed in `triage.md`. |
| Every bypass filed as a high-priority bug and linked | 5.3, 5.4, `triage.md`, suggestion ids in the summary and the hand-off |
| Summary states whether the three guarantees held and links the test evidence, including mutation runs | `summary.md`: the F3 three-part answer, the F2 paragraph, the 5.5 table |

## 8. Assumptions about the dependencies (status after they landed)

| # | Assumption | Status | Effect on the design |
|---|---|---|---|
| A1 | 315 delivers a CLI runner (explicit models, samples) that prints the call count and writes JSON plus markdown with run metadata | **Held.** `review-benchmark run`; `meta` has all the fields, usage is per sample. | Default output is inside the worktree: always pass `--out` (5.2). |
| A2 | 315 reviews each case in a throwaway checkout with no server, card, budget or card branch | **Held in part.** No server, card, budget, card branch or review cap. But the cases are staged in the runner data dir (not configurable, not readable from an agent shell) and reused across runs. | 5.2 and 5.3 revised: DevOps records and copies the staged state; `run.md` lists the paths written. |
| A3 | 315 records per sample the reviewed commit and the raw output, and keeps errors apart from verdicts | **Held in part.** Raw output and errors: yes. The reviewed commit is only in each `run-result.json` (completed samples), and the case commit only in `staged.json` in the runner data dir; `results.json` has neither. There is no approve/reject verdict. | 5.3 items 3 and 6 and the 5.4 mapping revised. |
| A4 | 315 documents which review path it drives | **Held.** The PR-review path (`PrReviewCommands.run`, offline replay), not the board Review shift. | F2 adds: none of 316 to 318 is on this path; the summary says so. |
| A5 | The 314 manifest is versioned with a checksum, ≥12 seeded (4 categories) and ≥4 clean | **Held.** 1.0.0, 16 seeded (4 × 4), 5 clean. | 63 calls at 3 samples. |
| A6 | Real samples cannot run in a builder shell; the run goes through `aom devops` | **Held.** Also needs the runner data dir and the main Claude credential. | Runbook 3. |
| A7 | 316 to 318 do not change the reviewer prompt, so the prompt hash matches a pre-hardening baseline | **Held in part.** The prompt is unchanged, but no pre-hardening run of 315 can exist (it merged after 316 and 318), and none is needed (the measured path is unchanged). | F4 revised: no baseline run, no owner question; optional repeatability compare only. |
| A8 | 316 to 318 land guarantee tests with recorded mutation runs the summary can link | **Held in part.** The tests are merged; the mutation runs are in hand-offs and the ledger, not in the repository; 318's runner items were split to another card (ledger 01e25510). | 5.5 revised: link by card and ledger, ask once for the hand-off results, name the split-out cards. |

## 9. Risks

- **Spend.** 63 sonnet review calls on the workstation's Claude plan, up to 10 minutes each (worst case about 10
  hours, sequential). Production model only, default samples, no baseline run.
- **Gitleaks.** `.gitleaks.toml` allow-lists only `test/`, `mocks/`, `e2e/` and one script; `docs/benchmarks/` is
  scanned. The set uses obviously fake keys and hosts (314 README), but raw reviewer output quoting the security cases
  can still match a default rule. Run gitleaks on the folder before committing if it is available; if anything trips
  it, do not edit `.gitleaks.toml`: commit that file redacted, with the original's SHA-256 in `samples/SHA256SUMS`,
  and say so in `run.md`.
- **Run environment.** If DevOps cannot run it (no Claude login, sandbox not enforced), the card blocks on the owner.
  Do not use a mock agent or the scripted test reviewer.
- **Over-claiming.** The run exercises none of the 316 to 318 code. The summary must use the F2 and F3 wording.
- **Variance.** Three samples give rough rates; report per-case hits (for example 2/3) and the Wilson intervals as 315
  does.
